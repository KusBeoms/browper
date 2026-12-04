#pragma once

#include <functional>
#include <string>
#include <vector>

#include <nlohmann/json.hpp>

struct sockaddr;

namespace browper {

struct Response {
    long status = 0;
    std::string body, contentType, finalUrl;
    std::string error;  // empty when a response arrived, else a code such as TIMEOUT
};

using Fetch = std::function<Response(const std::string& url)>;

// http.cpp
bool isPublicAddress(const sockaddr* address);
// GET over http(s). Never connects to a loopback, private or link-local address, whatever the name or redirect says.
Response httpGet(const std::string& url, long timeoutSeconds);

// web.cpp
struct Hit {
    std::string title, url, snippet, date;  // date: YYYY-MM-DD or empty
};

struct Page {
    std::string title, text, publishedAt;
    bool hasPassword = false;
};

std::vector<Hit> parseResults(const std::string& html);      // DuckDuckGo's HTML page
std::vector<Hit> parseBingResults(const std::string& html);
Page parsePage(const std::string& body, const std::string& contentType);
// Empty when the page is worth reading, else LOGIN_REQUIRED, ERROR_PAGE, REDIRECTED_AWAY or EMPTY_CONTENT.
std::string judgePage(const std::string& requestedUrl, const std::string& finalUrl, const Page& page,
                      size_t minChars, bool rejectCrossSite);

struct ToolResult {
    std::string text;
    bool isError = false;
};

ToolResult webSearch(const nlohmann::json& args, const Fetch& fetch);
ToolResult fetchUrl(const nlohmann::json& args, const Fetch& fetch);

}  // namespace browper
