#include "browper.hpp"

#ifdef _WIN32
#include <winsock2.h>
#include <ws2tcpip.h>
#else
#include <arpa/inet.h>
#include <netinet/in.h>
#include <sys/socket.h>
#endif

#include <iostream>
#include <mutex>

using namespace browper;
using nlohmann::json;

static int failures = 0;
#define CHECK(condition)                                                              \
    do {                                                                              \
        if (!(condition)) {                                                           \
            std::cerr << __FILE__ << ':' << __LINE__ << " failed: " #condition "\n"; \
            ++failures;                                                               \
        }                                                                             \
    } while (0)

static bool contains(const std::string& s, const std::string& part) { return s.find(part) != std::string::npos; }

static bool publicAddress(int family, const char* text) {
    sockaddr_storage storage{};
    storage.ss_family = static_cast<decltype(storage.ss_family)>(family);
    void* out = family == AF_INET ? static_cast<void*>(&reinterpret_cast<sockaddr_in*>(&storage)->sin_addr)
                                  : static_cast<void*>(&reinterpret_cast<sockaddr_in6*>(&storage)->sin6_addr);
    CHECK(inet_pton(family, text, out) == 1);
    return isPublicAddress(reinterpret_cast<sockaddr*>(&storage));
}

static std::string result(const std::string& href, const std::string& title, const std::string& extra = "") {
    return "<div class=\"result results_links " + extra + "\"><h2><a class=\"result__a\" href=\"" + href + "\">" + title +
           "</a></h2><a class=\"result__snippet\">요약 " + title + "</a></div>";
}

static Response page(const std::string& body, const std::string& type = "text/html; charset=utf-8") {
    Response r;
    r.status = 200;
    r.body = body;
    r.contentType = type;
    return r;
}

int main() {
    // Only public addresses are ever connected to.
    for (const char* ip : {"127.0.0.1", "10.1.2.3", "172.16.0.1", "172.31.255.255", "192.168.0.1", "169.254.169.254",
                           "100.64.0.1", "0.0.0.0", "224.0.0.1", "255.255.255.255"})
        CHECK(!publicAddress(AF_INET, ip));
    for (const char* ip : {"8.8.8.8", "172.32.0.1", "1.1.1.1"}) CHECK(publicAddress(AF_INET, ip));
    for (const char* ip : {"::1", "::", "fe80::1", "fc00::1", "fd12::1", "::ffff:127.0.0.1", "64:ff9b::7f00:1",
                           "2002:7f00:1::", "2001:db8::1", "ff02::1"})
        CHECK(!publicAddress(AF_INET6, ip));
    CHECK(publicAddress(AF_INET6, "2606:4700:4700::1111"));

    // Result links are unwrapped; advertisements are left out.
    std::string list = result("//duckduckgo.com/l/?uddg=https%3A%2F%2Fa.example%2F1%3Fx%3D2&amp;rut=z", "첫째") +
                       result("https://duckduckgo.com/y.js?ad=1", "광고") +
                       result("https://b.example/", "둘째", "result--ad") + result("https://c.example/3", "<b>셋째</b>");
    auto hits = parseResults(list);
    CHECK(hits.size() == 2);
    CHECK(hits.size() == 2 && hits[0].url == "https://a.example/1?x=2" && hits[0].snippet == "요약 첫째");
    CHECK(hits.size() == 2 && hits[1].title == "셋째");

    // Bing stands in when DuckDuckGo challenges, its links unwrapped.
    std::string bing = "<ol><li class=\"b_algo\"><h2><a href=\"https://www.bing.com/ck/a?p=1&amp;u=a1aHR0cHM6Ly9hLmV4YW1wbGUvMQ&amp;ntb=1\">빙</a></h2>"
                       "<div class=\"b_caption\"><p>빙 요약</p></div></li></ol>";
    auto bingHits = parseBingResults(bing);
    CHECK(bingHits.size() == 1 && bingHits[0].url == "https://a.example/1" && bingHits[0].snippet == "빙 요약");
    ToolResult viaBing = webSearch(json{{"query", "x"}}, [&](const std::string& url) {
        if (contains(url, "duckduckgo")) {
            Response r = page("<div class=\"anomaly-modal\"></div>");
            r.status = 202;
            return r;
        }
        return contains(url, "bing.com") ? page(bing) : page("");
    });
    CHECK(!viaBing.isError && contains(viaBing.text, "https://a.example/1"));

    // Menus go, short lines with numbers stay, the article is preferred over the rest of the body.
    std::string longLine(400, 'a');
    Page p = parsePage("<html><head><title> 제목 </title><meta property='article:published_time' content='2026-12-04T10:00'></head>"
                       "<body><div>홈</div><nav>메뉴</nav><article><ul><li>뉴스</li><li>스포츠</li><li>연예</li><li>날씨</li></ul>"
                       "<p>5°C</p><p>" + longLine + ".</p><script>x()</script></article><div>바깥</div></body></html>",
                       "text/html");
    CHECK(p.title == "제목");
    CHECK(p.publishedAt == "2026-12-04");
    CHECK(p.text == "5°C\n" + longLine + ".");

    // EUC-KR is converted.
    CHECK(contains(parsePage("<meta charset=\"euc-kr\"><body><p>\xC7\xD1\xB1\xDB 1.</p></body>", "text/html").text, "한글 1."));
    CHECK(parsePage("\x89PNG", "image/png").text.empty());

    Page login = parsePage("<body><p>로그인이 필요합니다</p></body>", "text/html");
    CHECK(judgePage("https://a.example/1", "https://a.example/1", login, 5, true) == "LOGIN_REQUIRED");
    Page ok;
    ok.text = std::string(2000, 'a');
    CHECK(judgePage("https://a.example/1", "https://www.a.example/1", ok, 200, true).empty());
    CHECK(judgePage("https://a.example/1", "https://a.example/", ok, 200, true) == "REDIRECTED_AWAY");
    CHECK(judgePage("https://a.example/1", "https://other.example/1", ok, 200, true) == "REDIRECTED_AWAY");

    // A search reads the top pages, trusted ones first and front pages last, within the length asked for.
    std::string article = "<article><p>날씨 ";
    for (int i = 0; i < 1000; ++i) article += "맑음 ";
    article += "입니다.</p></article>";
    std::vector<std::string> fetched;
    std::mutex lock;
    auto fetch = [&](const std::string& url) {
        if (contains(url, "duckduckgo.com"))
            return page(result("https://front.example/", "날씨 첫 화면") + result("https://a.example/1", "날씨 하나") +
                        result("https://www.yna.co.kr/2", "날씨 둘") + result("https://b.example/gone", "날씨 셋"));
        std::lock_guard<std::mutex> guard(lock);
        fetched.push_back(url);
        if (contains(url, "gone")) {
            Response r = page("");
            r.status = 404;
            return r;
        }
        Response r = page(article);
        r.finalUrl = url;
        return r;
    };
    ToolResult found = webSearch(json{{"query", "날씨"}, {"maxChars", 4700}}, fetch);
    CHECK(!found.isError);
    CHECK(found.text.rfind("[1] 날씨 둘\nhttps://www.yna.co.kr/2\n", 0) == 0);
    CHECK(contains(found.text, "요약 날씨 셋"));  // an unreadable page keeps its snippet
    CHECK(fetched.size() == 4);
    size_t characters = 0;
    for (char c : found.text) characters += (c & 0xC0) != 0x80;
    CHECK(characters <= 4700);

    auto blocked = [](const std::string&) {
        Response r = page("<div class=\"anomaly-modal\"></div>");
        r.status = 202;
        return r;
    };
    CHECK(webSearch(json{{"query", "x"}}, blocked).isError);
    CHECK(webSearch(json::object(), blocked).isError);
    CHECK(webSearch(json{{"query", "x"}, {"maxAge", "soon"}}, blocked).isError);
    CHECK(fetchUrl(json{{"url", "file:///etc/passwd"}}, blocked).isError);

    // The real transport refuses this computer.
    CHECK(httpGet("http://127.0.0.1:1/", 3).error == "BLOCKED_ADDRESS");
    CHECK(httpGet("file:///etc/passwd", 3).error == "UNSUPPORTED_PROTOCOL");

    if (failures == 0) std::cout << "all tests passed\n";
    return failures == 0 ? 0 : 1;
}
