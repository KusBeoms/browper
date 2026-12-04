// browper: an MCP server over stdio (one JSON-RPC message per line) with two tools, web_search and fetch_url.
#include "browper.hpp"

#include <curl/curl.h>

#include <iostream>

#ifdef _WIN32
#include <fcntl.h>
#include <io.h>
#include <cstdio>
#endif

using nlohmann::json;

namespace {

void send(const json& message) {
    // Pages can hold broken UTF-8: replaced, not thrown.
    std::cout << message.dump(-1, ' ', false, json::error_handler_t::replace) << '\n' << std::flush;
}

json tool(const char* name, const char* description, json properties, const char* required) {
    return {{"name", name},
            {"description", description},
            {"inputSchema", {{"type", "object"}, {"properties", std::move(properties)}, {"required", {required}}}},
            {"annotations", {{"readOnlyHint", true}, {"openWorldHint", true}}}};
}

json tools() {
    return json::array(
        {tool("web_search",
              "Search the web (DuckDuckGo) and read the top pages. Returns numbered results with title, URL, date and page text.",
              {{"query", {{"type", "string"}, {"description", "Search words."}}},
               {"maxAge", {{"type", "string"}, {"description", "Only recent results: 7d, 2w, 3m, 1y."}}},
               {"maxChars", {{"type", "integer"}, {"description", "Length limit of the whole answer (default 12000)."}}}},
              "query"),
         tool("fetch_url",
              "Read one web page as text. Pages that need JavaScript to show their content cannot be read.",
              {{"url", {{"type", "string"}, {"description", "http(s) address."}}},
               {"maxChars", {{"type", "integer"}, {"description", "Length limit of the text (default 10000)."}}}},
              "url")});
}

void handle(const json& request) {
    if (!request.is_object()) return;
    auto id = request.find("id");
    auto method = request.find("method");
    if (id == request.end() || method == request.end() || !method->is_string()) return;  // notifications need no answer
    json params = request.value("params", json::object());
    auto reply = [&](json result) { send({{"jsonrpc", "2.0"}, {"id", *id}, {"result", std::move(result)}}); };
    auto fail = [&](int code, const std::string& message) {
        send({{"jsonrpc", "2.0"}, {"id", *id}, {"error", {{"code", code}, {"message", message}}}});
    };
    std::string name = method->get<std::string>();

    if (name == "initialize") {
        reply({{"protocolVersion", params.is_object() ? params.value("protocolVersion", "2025-06-18") : "2025-06-18"},
               {"capabilities", {{"tools", json::object()}}},
               {"serverInfo", {{"name", "browper"}, {"version", "2.0.0"}}}});
    } else if (name == "ping") {
        reply(json::object());
    } else if (name == "tools/list") {
        reply({{"tools", tools()}});
    } else if (name == "tools/call" && params.is_object()) {
        std::string called = params.value("name", "");
        json args = params.value("arguments", json::object());
        if (!args.is_object()) args = json::object();
        browper::ToolResult result;
        if (called == "web_search") {
            result = browper::webSearch(args, [](const std::string& url) { return browper::httpGet(url, 8); });
        } else if (called == "fetch_url") {
            result = browper::fetchUrl(args, [](const std::string& url) { return browper::httpGet(url, 15); });
        } else {
            return fail(-32602, "unknown tool: " + called);
        }
        reply({{"content", json::array({{{"type", "text"}, {"text", result.text}}})}, {"isError", result.isError}});
    } else {
        fail(-32601, "unknown method: " + name);
    }
}

}  // namespace

int main() {
#ifdef _WIN32
    _setmode(_fileno(stdin), _O_BINARY);
    _setmode(_fileno(stdout), _O_BINARY);
#endif
    std::ios::sync_with_stdio(false);
    curl_global_init(CURL_GLOBAL_DEFAULT);
    std::string line;
    while (std::getline(std::cin, line)) {
        try {
            handle(json::parse(line));
        } catch (const json::parse_error&) {
            send({{"jsonrpc", "2.0"}, {"id", nullptr}, {"error", {{"code", -32700}, {"message", "parse error"}}}});
        } catch (const std::exception& e) {
            std::cerr << "browper: " << e.what() << '\n';
            json request = json::parse(line, nullptr, false);
            if (request.is_object() && request.contains("id"))
                send({{"jsonrpc", "2.0"}, {"id", request["id"]}, {"error", {{"code", -32603}, {"message", "internal error"}}}});
        }
    }
    curl_global_cleanup();
}
