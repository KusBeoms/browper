// DuckDuckGo search and page reading without a browser: what the page's HTML holds is what is read.
#include "browper.hpp"

#include <lexbor/dom/dom.h>
#include <lexbor/encoding/encoding.h>
#include <lexbor/html/html.h>

#include <algorithm>
#include <cstdio>
#include <cstring>
#include <ctime>
#include <future>
#include <memory>
#include <regex>
#include <set>
#include <tuple>

namespace browper {
namespace {

using nlohmann::json;

// ---------- text ----------

bool isSpace(char c) { return c == ' ' || c == '\t' || c == '\r' || c == '\n' || c == '\f' || c == '\v'; }

std::string lower(std::string s) {
    for (char& c : s)
        if (c >= 'A' && c <= 'Z') c += 'a' - 'A';
    return s;
}

bool contains(const std::string& s, const char* part) { return s.find(part) != std::string::npos; }

// Runs of white space (non-breaking spaces too) become one space.
std::string squeeze(const std::string& s) {
    std::string out;
    bool space = false;
    for (size_t i = 0; i < s.size(); ++i) {
        if (isSpace(s[i])) { space = true; continue; }
        if (s[i] == '\xC2' && i + 1 < s.size() && s[i + 1] == '\xA0') { space = true; ++i; continue; }
        if (space && !out.empty()) out += ' ';
        space = false;
        out += s[i];
    }
    return out;
}

// Length and cutting in characters, not bytes: a Korean letter is three bytes.
size_t chars(const std::string& s) {
    return std::count_if(s.begin(), s.end(), [](char c) { return (c & 0xC0) != 0x80; });
}

std::string cut(const std::string& s, size_t max) {
    size_t n = 0;
    for (size_t i = 0; i < s.size(); ++i)
        if ((s[i] & 0xC0) != 0x80 && ++n > max) return s.substr(0, i) + "…";
    return s;
}

void appendUtf8(std::string& out, uint32_t c) {
    if (c < 0x80) {
        out += static_cast<char>(c);
    } else if (c < 0x800) {
        out += static_cast<char>(0xC0 | c >> 6);
        out += static_cast<char>(0x80 | (c & 0x3F));
    } else if (c < 0x10000) {
        out += static_cast<char>(0xE0 | c >> 12);
        out += static_cast<char>(0x80 | (c >> 6 & 0x3F));
        out += static_cast<char>(0x80 | (c & 0x3F));
    } else {
        out += static_cast<char>(0xF0 | c >> 18);
        out += static_cast<char>(0x80 | (c >> 12 & 0x3F));
        out += static_cast<char>(0x80 | (c >> 6 & 0x3F));
        out += static_cast<char>(0x80 | (c & 0x3F));
    }
}

// Older Korean sites still send EUC-KR; the HTML parser wants UTF-8.
std::string toUtf8(const std::string& body, const std::string& contentType) {
    static const std::regex charset(R"(charset\s*=\s*["']?\s*([A-Za-z0-9_\-]+))", std::regex::icase);
    std::smatch m;
    std::string head = contentType + " " + body.substr(0, 4096);
    if (!std::regex_search(head, m, charset)) return body;
    std::string name = m[1].str();
    const lxb_encoding_data_t* encoding =
        lxb_encoding_data_by_pre_name(reinterpret_cast<const lxb_char_t*>(name.data()), name.size());
    if (!encoding || encoding->encoding == LXB_ENCODING_UTF_8) return body;

    lxb_encoding_decode_t decode;
    lxb_codepoint_t buffer[4096];
    if (lxb_encoding_decode_init(&decode, encoding, buffer, 4096) != LXB_STATUS_OK) return body;
    static const lxb_codepoint_t replacement[] = {LXB_ENCODING_REPLACEMENT_CODEPOINT};  // lexbor's macro is C only
    lxb_encoding_decode_replace_set(&decode, replacement, 1);

    std::string out;
    auto flush = [&] {
        for (size_t i = 0, n = lxb_encoding_decode_buf_used(&decode); i < n; ++i) appendUtf8(out, buffer[i]);
        lxb_encoding_decode_buf_used_set(&decode, 0);
    };
    const lxb_char_t* data = reinterpret_cast<const lxb_char_t*>(body.data());
    const lxb_char_t* end = data + body.size();
    lxb_status_t status;
    do {
        status = encoding->decode(&decode, &data, end);
        flush();
    } while (status == LXB_STATUS_SMALL_BUFFER);
    lxb_encoding_decode_finish(&decode);
    flush();
    return out;
}

// ---------- DOM ----------

struct Document {
    lxb_html_document_t* doc = lxb_html_document_create();
    explicit Document(const std::string& html) {
        if (doc) lxb_html_document_parse(doc, reinterpret_cast<const lxb_char_t*>(html.data()), html.size());
    }
    ~Document() {
        if (doc) lxb_html_document_destroy(doc);
    }
    Document(const Document&) = delete;
    Document& operator=(const Document&) = delete;
    lxb_dom_node_t* root() const { return doc ? lxb_dom_interface_node(doc) : nullptr; }
};

bool isElement(lxb_dom_node_t* n) { return n->type == LXB_DOM_NODE_TYPE_ELEMENT; }

std::string tag(lxb_dom_node_t* n) {
    if (!isElement(n)) return {};
    size_t length = 0;
    const lxb_char_t* name = lxb_dom_element_local_name(lxb_dom_interface_element(n), &length);
    return name ? std::string(reinterpret_cast<const char*>(name), length) : std::string();
}

std::string attr(lxb_dom_node_t* n, const char* name) {
    if (!isElement(n)) return {};
    size_t length = 0;
    const lxb_char_t* value = lxb_dom_element_get_attribute(
        lxb_dom_interface_element(n), reinterpret_cast<const lxb_char_t*>(name), std::strlen(name), &length);
    return value ? std::string(reinterpret_cast<const char*>(value), length) : std::string();
}

bool hasAttr(lxb_dom_node_t* n, const char* name) {
    return isElement(n) && lxb_dom_element_has_attribute(lxb_dom_interface_element(n),
                                                         reinterpret_cast<const lxb_char_t*>(name), std::strlen(name));
}

bool hasClass(lxb_dom_node_t* n, const char* name) {
    return contains(" " + squeeze(attr(n, "class")) + " ", (std::string(" ") + name + " ").c_str());
}

// Document order without recursion (pages can nest deeply). The visitor returns false to skip a node's children.
template <class Visit>
void walk(lxb_dom_node_t* root, Visit visit) {
    lxb_dom_node_t* n = root;
    while (n) {
        if (visit(n) && n->first_child) {
            n = n->first_child;
            continue;
        }
        while (n != root && !n->next) n = n->parent;
        if (n == root) break;
        n = n->next;
    }
}

std::string rawText(lxb_dom_node_t* n) {
    std::string out;
    walk(n, [&](lxb_dom_node_t* c) {
        if (c->type == LXB_DOM_NODE_TYPE_TEXT) {
            const lexbor_str_t& s = lxb_dom_interface_text(c)->char_data.data;
            out.append(reinterpret_cast<const char*>(s.data), s.length);
        }
        return true;
    });
    return out;
}

// Parts of a page that are not its text.
bool isNoise(lxb_dom_node_t* n) {
    static const std::set<std::string> tags = {"script", "style", "noscript", "template", "svg",    "iframe",
                                               "nav",    "footer", "aside",   "button",   "select", "head"};
    std::string name = tag(n);
    if (tags.count(name)) return true;
    if (name == "header") {  // an article's own header holds its headline
        for (auto* p = n->parent; p; p = p->parent)
            if (tag(p) == "article" || tag(p) == "main") return false;
        return true;
    }
    std::string role = attr(n, "role");
    if (role == "navigation" || role == "contentinfo" || role == "banner") return true;
    if (hasAttr(n, "hidden") || attr(n, "aria-hidden") == "true") return true;
    std::string style = lower(attr(n, "style"));
    return contains(style, "display:none") || contains(style, "display: none");
}

// The element's text, one line per block.
std::string blockText(lxb_dom_node_t* root) {
    static const std::set<std::string> blocks = {"p",  "div", "li", "ul",      "ol",      "h1",         "h2",   "h3",
                                                 "h4", "h5",  "h6", "tr",      "table",   "section",    "br",   "dt",
                                                 "dd", "pre", "main", "article", "header", "blockquote", "figure"};
    std::string out;
    lxb_dom_node_t* n = root;
    while (n) {
        bool enter = n == root || !isNoise(n);
        std::string name = tag(n);
        if (enter && n->type == LXB_DOM_NODE_TYPE_TEXT) {
            const lexbor_str_t& s = lxb_dom_interface_text(n)->char_data.data;
            // Line breaks in the source are only spaces.
            for (size_t i = 0; i < s.length; ++i) out += isSpace(static_cast<char>(s.data[i])) ? ' ' : static_cast<char>(s.data[i]);
        } else if (enter && blocks.count(name)) {
            out += '\n';
        } else if (name == "td" || name == "th" || name == "span") {
            out += ' ';
        }
        if (enter && n->first_child) {
            n = n->first_child;
            continue;
        }
        while (n != root && !n->next) {
            n = n->parent;
            if (blocks.count(tag(n))) out += '\n';
        }
        if (n == root) break;
        if (blocks.count(tag(n))) out += '\n';
        n = n->next;
    }
    return out;
}

// Four or more short lines in a row, none with a number or the end of a sentence, are a menu. Short lines with numbers
// (prices, temperatures) stay. A longer line the page repeats (share buttons, banners) is kept once.
std::string tidy(const std::string& text) {
    std::vector<std::string> kept, menu;
    std::set<std::string> seen;
    auto flush = [&] {
        if (menu.size() < 4) kept.insert(kept.end(), menu.begin(), menu.end());
        menu.clear();
    };
    for (size_t start = 0; start <= text.size();) {
        size_t end = text.find('\n', start);
        if (end == std::string::npos) end = text.size();
        std::string line = squeeze(text.substr(start, end - start));
        start = end + 1;
        if (line.empty()) continue;
        size_t length = chars(line);
        if (length >= 12 && !seen.insert(line).second) continue;
        bool digit = line.find_first_of("0123456789") != std::string::npos;
        char last = line.back();
        if (length < 25 && !digit && last != '.' && last != '?' && last != '!') {
            menu.push_back(line);
            continue;
        }
        flush();
        kept.push_back(line);
    }
    flush();
    std::string out;
    for (const auto& line : kept) out += (out.empty() ? "" : "\n") + line;
    return out;
}

// ---------- dates ----------

std::string formatDay(int year, int month, int day) {
    char buffer[16];
    std::snprintf(buffer, sizeof buffer, "%04d-%02d-%02d", year, month, day);
    return buffer;
}

std::string findDay(const std::string& s) {
    static const std::regex ymd(R"((\d{4})\s*(?:\.|-|/|년)\s*(\d{1,2})\s*(?:\.|-|/|월)\s*(\d{1,2}))");
    std::smatch m;
    if (!std::regex_search(s, m, ymd)) return {};
    int year = std::stoi(m[1]), month = std::stoi(m[2]), day = std::stoi(m[3]);
    if (year < 1995 || year > 2100 || month < 1 || month > 12 || day < 1 || day > 31) return {};
    return formatDay(year, month, day);
}

std::string dayAgo(int days) {
    std::time_t t = std::time(nullptr) - static_cast<std::time_t>(days) * 86400;
    std::tm tm{};
#ifdef _WIN32
    localtime_s(&tm, &t);
#else
    localtime_r(&t, &tm);
#endif
    return formatDay(tm.tm_year + 1900, tm.tm_mon + 1, tm.tm_mday);
}

// "7d", "2w", "3m", "1y" -> days; 0 when it is not one of these.
int maxAgeDays(const std::string& s) {
    static const std::regex pattern(R"(\s*(\d{1,4})\s*([dwmy])\s*)", std::regex::icase);
    std::smatch m;
    if (!std::regex_match(s, m, pattern)) return 0;
    char unit = lower(m[2].str())[0];
    return std::stoi(m[1]) * (unit == 'd' ? 1 : unit == 'w' ? 7 : unit == 'm' ? 30 : 365);
}

// ---------- URLs ----------

struct Url {
    std::string host, path, query;
};

Url splitUrl(const std::string& url) {
    Url u;
    size_t start = url.find("://");
    if (start == std::string::npos) return u;
    start += 3;
    size_t end = url.find_first_of("/?#", start);
    std::string authority = url.substr(start, end == std::string::npos ? std::string::npos : end - start);
    size_t at = authority.rfind('@');
    if (at != std::string::npos) authority.erase(0, at + 1);
    u.host = lower(authority.substr(0, authority.find(':')));
    if (end == std::string::npos) return u;
    std::string rest = url.substr(end, url.find('#', end) == std::string::npos ? std::string::npos : url.find('#', end) - end);
    size_t q = rest.find('?');
    u.path = rest.substr(0, q);
    if (q != std::string::npos) u.query = rest.substr(q + 1);
    return u;
}

bool isHttp(const std::string& url) {
    std::string l = lower(url.substr(0, 8));
    return l.rfind("http://", 0) == 0 || l.rfind("https://", 0) == 0;
}

bool isFrontPage(const std::string& url) {
    static const std::regex root(R"(^(/(index\.\w+|home)?)?/?$)", std::regex::icase);
    Url u = splitUrl(url);
    return u.query.empty() && u.path.size() < 40 && std::regex_match(u.path, root);
}

bool endsWithDomain(const std::string& host, const std::string& domain) {
    return host == domain || (host.size() > domain.size() &&
                              host.compare(host.size() - domain.size() - 1, std::string::npos, "." + domain) == 0);
}

// Sources read before others when a search returns them.
bool isTrusted(const std::string& url) {
    static const char* domains[] = {
        "namu.wiki", "google.com", "google.co.kr", "cloudflare.com", "tistory.com", "naver.com", "kusbeoms.com",
        "samsung.com", "sk.com", "skhynix.com", "lg.com", "lge.com", "hyundai.com", "hyundai.co.kr",
        "hyundai-motorgroup.com", "kia.com", "kakaocorp.com", "kakao.com", "posco.co.kr", "posco.com", "lotte.co.kr",
        "hanwha.co.kr", "hanwha.com", "doosan.com", "gs.co.kr", "cj.net", "kt.com", "apple.com", "microsoft.com",
        "amazon.com", "meta.com", "tesla.com", "nvidia.com", "intel.com", "tsmc.com", "toyota-global.com", "sony.com",
        "ibm.com", "oracle.com", "netflix.com", "walmart.com", "berkshirehathaway.com", "jpmorganchase.com",
        "visa.com", "boeing.com", "siemens.com", "volkswagen.com", "wikipedia.org", "go.kr", "yahoo.com",
        "investing.com", "alphasquare.co.kr", "bloomberg.com", "reuters.com", "cnbc.com", "wsj.com", "ft.com",
        "yna.co.kr", "chosun.com", "joongang.co.kr", "donga.com", "hani.co.kr", "khan.co.kr", "hankyung.com",
        "mk.co.kr", "sedaily.com", "edaily.co.kr", "ytn.co.kr", "kbs.co.kr", "mbc.co.kr", "sbs.co.kr", "bbc.com",
        "nytimes.com", "cnn.com"};
    std::string host = splitUrl(url).host;
    return std::any_of(std::begin(domains), std::end(domains),
                       [&](const char* d) { return endsWithDomain(host, d); });
}

std::string percent(const std::string& s) {
    static const char* hex = "0123456789ABCDEF";
    std::string out;
    for (unsigned char c : s) {
        if (std::isalnum(c) || c == '-' || c == '_' || c == '.' || c == '~') {
            out += static_cast<char>(c);
        } else {
            out += '%';
            out += hex[c >> 4];
            out += hex[c & 15];
        }
    }
    return out;
}

std::string unpercent(const std::string& s) {
    auto value = [](char c) {
        return c >= '0' && c <= '9' ? c - '0' : c >= 'a' && c <= 'f' ? c - 'a' + 10 : c >= 'A' && c <= 'F' ? c - 'A' + 10 : -1;
    };
    std::string out;
    for (size_t i = 0; i < s.size(); ++i) {
        if (s[i] == '%' && i + 2 < s.size() && value(s[i + 1]) >= 0 && value(s[i + 2]) >= 0) {
            out += static_cast<char>(value(s[i + 1]) * 16 + value(s[i + 2]));
            i += 2;
        } else {
            out += s[i];
        }
    }
    return out;
}

// DuckDuckGo routes result links through /l/?uddg=<target>.
std::string target(const std::string& href) {
    size_t at = href.find("uddg=");
    if (at != std::string::npos) return unpercent(href.substr(at + 5, href.find('&', at) - at - 5));
    return href.rfind("//", 0) == 0 ? "https:" + href : href;
}

// Bing routes result links through /ck/a?...&u=a1<the target in URL-safe Base64>.
std::string bingTarget(const std::string& href) {
    if (!contains(href, "bing.com/ck/")) return href;
    size_t at = href.find("&u=a1");
    if (at == std::string::npos) return {};
    std::string out;
    uint32_t bits = 0;
    int count = 0;
    for (size_t i = at + 5; i < href.size() && href[i] != '&'; ++i) {
        char c = href[i];
        int v = c >= 'A' && c <= 'Z' ? c - 'A' : c >= 'a' && c <= 'z' ? c - 'a' + 26
              : c >= '0' && c <= '9' ? c - '0' + 52 : c == '-' ? 62 : c == '_' ? 63 : -1;
        if (v < 0) break;
        bits = bits << 6 | v;
        if ((count += 6) >= 8) out += static_cast<char>(bits >> (count -= 8) & 0xFF);
    }
    return out;
}

// A Naver blog post's own address is an empty frame; the mobile one holds the text.
std::string readable(const std::string& url) {
    static const std::regex blog(R"(^https?://blog\.naver\.com/([\w\-]+)/(\d+))");
    std::smatch m;
    return std::regex_search(url, m, blog) ? "https://m.blog.naver.com/" + m[1].str() + "/" + m[2].str() : url;
}

// ---------- arguments ----------

std::string stringArg(const json& args, const char* key) {
    auto it = args.find(key);
    return it != args.end() && it->is_string() ? it->get<std::string>() : std::string();
}

size_t sizeArg(const json& args, const char* key, size_t fallback, size_t min, size_t max) {
    auto it = args.find(key);
    if (it == args.end() || !it->is_number()) return fallback;
    double v = it->get<double>();
    return v < min ? min : v > max ? max : static_cast<size_t>(v);
}

bool blockedBySearch(const std::string& body) {
    return contains(body, "anomaly-modal") || contains(body, "anomaly.js") || contains(body, "challenge-form");
}

// Query words for a rough relevance check: two characters or more, operators and quotes aside.
std::vector<std::string> terms(const std::string& query) {
    std::vector<std::string> out;
    std::string word;
    auto push = [&] {
        if (chars(word) >= 2 && word[0] != '-' && !contains(word, "site:")) out.push_back(lower(word));
        word.clear();
    };
    for (char c : query) {
        if (isSpace(c) || c == '"' || c == '\'' || c == '(' || c == ')') push();
        else word += c;
    }
    push();
    return out;
}

}  // namespace

std::vector<Hit> parseResults(const std::string& html) {
    Document document(html);
    std::vector<Hit> hits;
    if (!document.root()) return hits;
    walk(document.root(), [&](lxb_dom_node_t* n) {
        if (!isElement(n)) return true;
        if (hasClass(n, "result--ad")) return false;
        if (hasClass(n, "result__a")) {
            std::string url = target(attr(n, "href"));
            std::string host = splitUrl(url).host;
            // An advertisement's link stays on DuckDuckGo.
            if (isHttp(url) && !endsWithDomain(host, "duckduckgo.com")) hits.push_back({squeeze(rawText(n)), url, "", ""});
            else hits.push_back({});
            return false;
        }
        if (hits.empty()) return true;
        if (hasClass(n, "result__snippet")) {
            hits.back().snippet = squeeze(rawText(n));
            return false;
        }
        if (hasClass(n, "result__extras__url")) {
            hits.back().date = findDay(rawText(n).substr(0, 600));
            return false;
        }
        return true;
    });
    hits.erase(std::remove_if(hits.begin(), hits.end(), [](const Hit& h) { return h.url.empty(); }), hits.end());
    return hits;
}

std::vector<Hit> parseBingResults(const std::string& html) {
    Document document(html);
    std::vector<Hit> hits;
    if (!document.root()) return hits;
    walk(document.root(), [&](lxb_dom_node_t* item) {
        if (!isElement(item) || !hasClass(item, "b_algo")) return true;
        Hit hit;
        walk(item, [&](lxb_dom_node_t* n) {
            std::string name = tag(n);
            if (hit.url.empty() && name == "a" && n->parent && tag(n->parent) == "h2") {
                hit.url = bingTarget(attr(n, "href"));
                hit.title = squeeze(rawText(n));
            }
            if (hit.snippet.empty() && name == "p") hit.snippet = squeeze(rawText(n));
            return true;
        });
        if (isHttp(hit.url) && !endsWithDomain(splitUrl(hit.url).host, "bing.com")) hits.push_back(std::move(hit));
        return false;
    });
    return hits;
}

Page parsePage(const std::string& body, const std::string& contentType) {
    Page page;
    std::string utf8 = toUtf8(body, contentType);
    std::string type = lower(contentType);
    if (!type.empty() && !contains(type, "html") && !contains(type, "xml")) {
        // Plain text and Markdown are read as they are; anything else (images, PDF) has no text here.
        if (contains(type, "text/") || contains(type, "json")) page.text = tidy(utf8);
        return page;
    }

    Document document(utf8);
    if (!document.root()) return page;

    static const std::set<std::string> rootIds = {"dic_area", "newsct_article", "articleBodyContents", "postViewArea",
                                                  "mw-content-text", "article-body", "content"};
    static const char* rootClasses[] = {"se-main-container", "tt_article_useless_p_margin", "entry-content",
                                        "article_view", "article-body", "article_body", "content", "post"};
    std::vector<lxb_dom_node_t*> candidates;
    lxb_dom_node_t* bodyNode = nullptr;
    std::string metaDate, jsonDate, timeDate;

    walk(document.root(), [&](lxb_dom_node_t* n) {
        if (!isElement(n)) return true;
        std::string name = tag(n);
        if (name == "body") bodyNode = n;
        if (name == "title" && page.title.empty()) page.title = squeeze(rawText(n));
        if (name == "input" && lower(attr(n, "type")) == "password") page.hasPassword = true;
        if (name == "meta" && metaDate.empty()) {
            std::string key = attr(n, "property") + attr(n, "name") + attr(n, "itemprop");
            if (contains(key, "published_time") || key == "datePublished" || key == "pubdate" || key == "date")
                metaDate = findDay(attr(n, "content").substr(0, 40));
        }
        if (name == "script" && jsonDate.empty() && attr(n, "type") == "application/ld+json") {
            std::string data = rawText(n);
            size_t at = data.find("\"datePublished\"");
            if (at != std::string::npos) jsonDate = findDay(data.substr(at, 60));
        }
        if (name == "time" && timeDate.empty()) timeDate = findDay(attr(n, "datetime").substr(0, 40));

        bool candidate = name == "article" || name == "main" || attr(n, "role") == "main" ||
                         attr(n, "itemprop") == "articleBody" || rootIds.count(attr(n, "id")) != 0;
        for (const char* c : rootClasses) candidate = candidate || hasClass(n, c);
        if (candidate) candidates.push_back(n);
        return true;
    });

    // The known content container with the most text, else the whole body.
    size_t best = 0;
    for (size_t i = 0; i < candidates.size() && i < 50; ++i) {
        std::string text = tidy(blockText(candidates[i]));
        size_t length = chars(text);
        if (length >= 200 && length > best) {
            best = length;
            page.text = std::move(text);
        }
    }
    if (page.text.empty() && bodyNode) page.text = tidy(blockText(bodyNode));

    page.publishedAt = !metaDate.empty() ? metaDate : !jsonDate.empty() ? jsonDate : timeDate;
    if (page.publishedAt.empty()) page.publishedAt = findDay(cut(page.text, 300));
    return page;
}

std::string judgePage(const std::string& requestedUrl, const std::string& finalUrl, const Page& page,
                      size_t minChars, bool rejectCrossSite) {
    static const std::regex loginUrl(
        R"((^|[/.?&=_\-])(login|log-in|signin|sign-in|sign_in|nidlogin|oauth|sso|auth|accounts?)([/.?&=_\-]|$))",
        std::regex::icase);
    static const std::regex loginText(
        R"((로그인(이|을)?\s*(필요|해\s*주세요|하세요|후)|회원만|please\s+(log|sign)\s*in|(log|sign)\s*in\s+to\s+(continue|view|see)|login required|you must be logged in))",
        std::regex::icase);
    static const std::regex errorText(
        R"((\b404\b|not\s+found|페이지를\s*찾을\s*수\s*없|존재하지\s*않는\s*(페이지|게시|글|문서|기사)|삭제(된|되었)|비공개|접근(할\s*수\s*없|이\s*제한|\s*권한)|권한이\s*없|page\s+(does\s*not|doesn'?t|no\s+longer)\s+exist|has\s+been\s+(removed|deleted)|something\s+went\s+wrong|오류가\s*발생|error\s+occurred|잘못된\s*(접근|경로|요청)))",
        std::regex::icase);

    Url requested = splitUrl(requestedUrl), final = splitUrl(finalUrl);
    bool isShort = chars(page.text) < 1500;  // longer pages that mention "404" or "login" are real content
    std::string head = page.title + " " + cut(page.text, 300);

    if (std::regex_search(final.host + final.path, loginUrl) && !std::regex_search(requested.host + requested.path, loginUrl))
        return "LOGIN_REQUIRED";
    if (isShort && (page.hasPassword || std::regex_search(head, loginText))) return "LOGIN_REQUIRED";

    if (!finalUrl.empty() && requestedUrl != finalUrl) {
        auto bare = [](std::string host) {
            for (const char* prefix : {"www.", "m.", "mobile."})
                if (host.rfind(prefix, 0) == 0) return host.substr(std::strlen(prefix));
            return host;
        };
        std::string a = bare(requested.host), b = bare(final.host);
        bool sameSite = endsWithDomain(a, b) || endsWithDomain(b, a);
        if (rejectCrossSite && !sameSite) return "REDIRECTED_AWAY";
        // Asked for a document, sent to the site's front page.
        if (sameSite && !isFrontPage(requestedUrl) && isFrontPage(finalUrl)) return "REDIRECTED_AWAY";
    }

    if (isShort && std::regex_search(head, errorText)) return "ERROR_PAGE";
    if (chars(page.text) < minChars) return "EMPTY_CONTENT";
    return {};
}

ToolResult webSearch(const json& args, const Fetch& fetch) {
    std::string query = squeeze(stringArg(args, "query"));
    if (query.empty()) return {"오류: 'query'가 필요합니다.", true};
    size_t maxChars = sizeArg(args, "maxChars", 12000, 1000, 100000);
    std::string age = stringArg(args, "maxAge");
    int days = maxAgeDays(age);
    if (!age.empty() && days == 0) return {"오류: 'maxAge'는 7d, 2w, 3m, 1y 형식입니다.", true};
    std::string cutoff = days ? dayAgo(days) : std::string();

    bool korean = std::any_of(query.begin(), query.end(), [](unsigned char c) { return c >= 0xEA && c <= 0xED; });
    std::string url = "https://html.duckduckgo.com/html/?q=" + percent(query);
    if (korean) url += "&kl=kr-kr";
    if (days) url += "&df=" + cutoff + ".." + dayAgo(-1);

    Response search = fetch(url);
    std::vector<Hit> hits = search.error.empty() ? parseResults(search.body) : std::vector<Hit>{};
    if (hits.empty()) {
        // DuckDuckGo challenges an address that asks too often: Bing stands in.
        Response bing = fetch("https://www.bing.com/search?q=" + percent(query) +
                              (korean ? "&setlang=ko&mkt=ko-KR&cc=KR" : "&setlang=en"));
        if (bing.error.empty()) hits = parseBingResults(bing.body);
        if (hits.empty()) {
            if (!search.error.empty() && !bing.error.empty())
                return {"오류: 검색 사이트에 연결하지 못했습니다 (" + search.error + ").", true};
            if (search.status != 200 || blockedBySearch(search.body))
                return {"오류: 검색 사이트가 요청을 막았습니다. 잠시 뒤 다시 시도하세요.", true};
            return {"검색 결과가 없습니다. 검색어를 바꿔 다시 검색하세요."};
        }
    }

    std::set<std::string> seen;
    hits.erase(std::remove_if(hits.begin(), hits.end(),
                              [&](const Hit& h) {
                                  return !seen.insert(h.url).second ||
                                         (!cutoff.empty() && (isFrontPage(h.url) || (!h.date.empty() && h.date < cutoff)));
                              }),
               hits.end());
    // A front page seldom answers a question. Then how many query words the title and summary hold; among equals,
    // trusted sources go first.
    std::vector<std::string> words = terms(query);
    auto rank = [&](const Hit& h) {
        std::string shown = lower(h.title + " " + h.snippet);
        auto matched = std::count_if(words.begin(), words.end(), [&](const std::string& w) { return contains(shown, w.c_str()); });
        return std::make_tuple(isFrontPage(h.url), -matched, !isTrusted(h.url));
    };
    std::stable_sort(hits.begin(), hits.end(), [&](const Hit& a, const Hit& b) { return rank(a) < rank(b); });

    // Read the top candidates at once; two spares stand in for the ones that turn out useless.
    constexpr size_t kRead = 3, kFetched = 5;
    struct Read {
        Page page;
        bool good = false;
    };
    std::vector<std::future<Read>> pending;
    for (size_t i = 0; i < hits.size() && i < kFetched; ++i) {
        pending.push_back(std::async(std::launch::async, [&fetch, link = readable(hits[i].url)] {
            Read read;
            Response r = fetch(link);
            if (!r.error.empty() || r.status >= 400) return read;
            read.page = parsePage(r.body, r.contentType);
            read.good = judgePage(link, r.finalUrl, read.page, 200, true).empty();
            return read;
        }));
    }
    std::vector<Read> reads;
    for (auto& p : pending) reads.push_back(p.get());

    std::vector<size_t> order, rest;
    for (size_t i = 0; i < hits.size(); ++i) {
        bool good = i < reads.size() && reads[i].good && order.size() < kRead &&
                    (cutoff.empty() || reads[i].page.publishedAt.empty() || reads[i].page.publishedAt >= cutoff);
        (good ? order : rest).push_back(i);
    }
    size_t readCount = order.size();
    order.insert(order.end(), rest.begin(), rest.end());

    double relevance = words.empty() ? 1 : 0;
    size_t pageChars = std::max<size_t>(500, maxChars * 27 / 100);
    std::string out;
    int number = 0;
    for (size_t k = 0; k < order.size(); ++k) {
        const Hit& h = hits[order[k]];
        bool full = k < readCount;
        std::string date = full && !reads[order[k]].page.publishedAt.empty() ? reads[order[k]].page.publishedAt : h.date;
        std::string text = full ? cut(reads[order[k]].page.text, pageChars) : cut(h.snippet, 200);
        std::string entry = "[" + std::to_string(number + 1) + "] " + cut(h.title, 100) + "\n" + h.url + "\n" +
                            (date.empty() ? "" : date + "\n") + text + "\n\n";
        if (chars(out) + chars(entry) > maxChars) continue;
        ++number;
        out += entry;
        std::string all = lower(h.title + " " + h.snippet + " " + (full ? reads[order[k]].page.text : ""));
        size_t found = std::count_if(words.begin(), words.end(), [&](const std::string& w) { return contains(all, w.c_str()); });
        if (!words.empty()) relevance = std::max(relevance, static_cast<double>(found) / words.size());
    }
    if (out.empty()) return {"검색 결과가 없습니다. 검색어를 바꾸거나 기간을 넓혀 다시 검색하세요."};
    while (!out.empty() && out.back() == '\n') out.pop_back();
    if (relevance < 0.5) out = "검색 결과가 검색어와 관련성이 낮습니다. 검색어를 바꿔 다시 검색하세요.\n\n" + out;
    return {out};
}

ToolResult fetchUrl(const json& args, const Fetch& fetch) {
    std::string url = squeeze(stringArg(args, "url"));
    if (url.empty()) return {"오류: 'url'이 필요합니다.", true};
    if (!contains(url, "://")) url = "https://" + url;
    if (!isHttp(url) || contains(url, " ")) return {"오류: http(s) 주소만 읽습니다 (INVALID_URL).", true};
    size_t maxChars = sizeArg(args, "maxChars", 10000, 100, 100000);

    std::string link = readable(url);
    Response r = fetch(link);
    if (!r.error.empty()) return {"오류: 페이지를 읽지 못했습니다 (" + r.error + ").", true};
    if (r.status >= 400) return {"오류: 페이지를 읽지 못했습니다 (HTTP_" + std::to_string(r.status) + ").", true};
    Page page = parsePage(r.body, r.contentType);
    std::string junk = judgePage(link, r.finalUrl, page, 50, false);
    if (!junk.empty()) return {"오류: 읽을 내용이 없습니다 (" + junk + ").", true};

    std::string out = page.title + "\n" + r.finalUrl + "\n";
    if (!page.publishedAt.empty()) out += page.publishedAt + "\n";
    return {out + "\n" + cut(page.text, maxChars)};
}

}  // namespace browper
