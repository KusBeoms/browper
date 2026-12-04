#include "browper.hpp"

#ifdef _WIN32
#include <winsock2.h>
#include <ws2tcpip.h>
#else
#include <netinet/in.h>
#include <sys/socket.h>
#endif

#include <curl/curl.h>

#include <cstdint>
#include <cstring>

namespace browper {
namespace {

constexpr size_t kMaxBytes = 2 * 1024 * 1024;

bool in4(uint32_t ip, uint32_t net, int bits) { return (ip >> (32 - bits)) == (net >> (32 - bits)); }

constexpr uint32_t v4(uint32_t a, uint32_t b, uint32_t c, uint32_t d) { return a << 24 | b << 16 | c << 8 | d; }

struct Transfer {
    std::string body;
    bool blocked = false, full = false;
};

// Runs for every connection, after name resolution and on every redirect: the one place a private address can be refused.
curl_socket_t openPublicSocket(void* data, curlsocktype, struct curl_sockaddr* address) {
    if (!isPublicAddress(&address->addr)) {
        static_cast<Transfer*>(data)->blocked = true;
        return CURL_SOCKET_BAD;
    }
    return socket(address->family, address->socktype, address->protocol);
}

size_t append(char* data, size_t size, size_t count, void* out) {
    auto* t = static_cast<Transfer*>(out);
    size_t bytes = size * count;
    if (t->body.size() + bytes > kMaxBytes) {  // keep what fits and stop
        t->body.append(data, kMaxBytes - t->body.size());
        t->full = true;
        return 0;
    }
    t->body.append(data, bytes);
    return bytes;
}

const char* errorCode(CURLcode code) {
    switch (code) {
        case CURLE_COULDNT_RESOLVE_HOST: return "DNS_NOT_RESOLVED";
        case CURLE_OPERATION_TIMEDOUT: return "TIMEOUT";
        case CURLE_COULDNT_CONNECT: return "CONNECTION_FAILED";
        case CURLE_SSL_CONNECT_ERROR:
        case CURLE_PEER_FAILED_VERIFICATION: return "SSL_ERROR";
        case CURLE_TOO_MANY_REDIRECTS: return "TOO_MANY_REDIRECTS";
        case CURLE_UNSUPPORTED_PROTOCOL: return "UNSUPPORTED_PROTOCOL";
        case CURLE_URL_MALFORMAT: return "INVALID_URL";
        default: return "FETCH_FAILED";
    }
}

}  // namespace

bool isPublicAddress(const sockaddr* address) {
    if (address->sa_family == AF_INET) {
        uint32_t ip = ntohl(reinterpret_cast<const sockaddr_in*>(address)->sin_addr.s_addr);
        return !(in4(ip, v4(0, 0, 0, 0), 8) || in4(ip, v4(10, 0, 0, 0), 8) || in4(ip, v4(100, 64, 0, 0), 10) ||
                 in4(ip, v4(127, 0, 0, 0), 8) || in4(ip, v4(169, 254, 0, 0), 16) || in4(ip, v4(172, 16, 0, 0), 12) ||
                 in4(ip, v4(192, 0, 0, 0), 24) || in4(ip, v4(192, 0, 2, 0), 24) || in4(ip, v4(192, 168, 0, 0), 16) ||
                 in4(ip, v4(198, 18, 0, 0), 15) || in4(ip, v4(198, 51, 100, 0), 24) ||
                 in4(ip, v4(203, 0, 113, 0), 24) || in4(ip, v4(224, 0, 0, 0), 3));
    }
    if (address->sa_family == AF_INET6) {
        unsigned char b[16];
        std::memcpy(b, &reinterpret_cast<const sockaddr_in6*>(address)->sin6_addr, 16);
        if ((b[0] & 0xE0) != 0x20) return false;  // global unicast (2000::/3) only
        if (b[0] == 0x20 && b[1] == 0x02) return false;  // 6to4 can carry a private IPv4
        // Teredo (2001:0::/32) and documentation (2001:db8::/32)
        if (b[0] == 0x20 && b[1] == 0x01 && ((b[2] == 0 && b[3] == 0) || (b[2] == 0x0d && b[3] == 0xb8))) return false;
        return true;
    }
    return false;
}

Response httpGet(const std::string& url, long timeoutSeconds) {
    Response response;
    CURL* curl = curl_easy_init();
    if (!curl) {
        response.error = "FETCH_FAILED";
        return response;
    }
    Transfer transfer;
    curl_slist* headers = nullptr;
    headers = curl_slist_append(headers, "Accept: text/html,application/xhtml+xml,text/plain;q=0.9,*/*;q=0.8");
    headers = curl_slist_append(headers, "Accept-Language: ko-KR,ko;q=0.9,en;q=0.8");

    curl_easy_setopt(curl, CURLOPT_URL, url.c_str());
    curl_easy_setopt(curl, CURLOPT_PROTOCOLS_STR, "http,https");
    curl_easy_setopt(curl, CURLOPT_REDIR_PROTOCOLS_STR, "http,https");
    curl_easy_setopt(curl, CURLOPT_FOLLOWLOCATION, 1L);
    curl_easy_setopt(curl, CURLOPT_MAXREDIRS, 5L);
    curl_easy_setopt(curl, CURLOPT_PROXY, "");  // through a proxy the address check would see only the proxy
    curl_easy_setopt(curl, CURLOPT_OPENSOCKETFUNCTION, openPublicSocket);
    curl_easy_setopt(curl, CURLOPT_OPENSOCKETDATA, &transfer);
    curl_easy_setopt(curl, CURLOPT_WRITEFUNCTION, append);
    curl_easy_setopt(curl, CURLOPT_WRITEDATA, &transfer);
    curl_easy_setopt(curl, CURLOPT_TIMEOUT, timeoutSeconds);
    curl_easy_setopt(curl, CURLOPT_CONNECTTIMEOUT, 5L);
    curl_easy_setopt(curl, CURLOPT_NOSIGNAL, 1L);
    curl_easy_setopt(curl, CURLOPT_COOKIEFILE, "");  // cookies within one transfer, for sites that redirect to set them
    curl_easy_setopt(curl, CURLOPT_ACCEPT_ENCODING, "");  // whatever this libcurl can decode
    curl_easy_setopt(curl, CURLOPT_USERAGENT,
                     "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/133.0.0.0 Safari/537.36");
    curl_easy_setopt(curl, CURLOPT_HTTPHEADER, headers);

    CURLcode code = curl_easy_perform(curl);
    if (code == CURLE_OK || transfer.full) {
        char* text = nullptr;
        curl_easy_getinfo(curl, CURLINFO_RESPONSE_CODE, &response.status);
        if (curl_easy_getinfo(curl, CURLINFO_CONTENT_TYPE, &text) == CURLE_OK && text) response.contentType = text;
        if (curl_easy_getinfo(curl, CURLINFO_EFFECTIVE_URL, &text) == CURLE_OK && text) response.finalUrl = text;
        response.body = std::move(transfer.body);
    } else {
        response.error = transfer.blocked ? "BLOCKED_ADDRESS" : errorCode(code);
    }
    curl_slist_free_all(headers);
    curl_easy_cleanup(curl);
    return response;
}

}  // namespace browper
