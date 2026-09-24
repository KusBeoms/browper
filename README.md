# browper

Puppeteer 기반 웹 스크래핑을 제공하는 MCP(Model Context Protocol) 서버입니다.
검색어(query)를 받아 DuckDuckGo 검색 결과를 스크래핑해 반환합니다.

## 설치

```sh
npm install
npx puppeteer browsers install chrome   # Chrome 바이너리가 아직 없다면 최초 1회 실행
npm run build
```

## 제공 도구

### `scrape_query`

검색어로 웹을 검색하고, 각 결과 페이지를 JavaScript 렌더링까지 기다린 뒤 본문·이미지·작성일을 추출해서 반환합니다.

입력:
- `query` (string, 필수) — 검색할 문자열
- `maxResults` (number, 선택, 기본값 5, 최대 20) — 반환할 최대 결과 수
- `fetchContent` (boolean, 선택, 기본값 true) — true면 각 결과 페이지에 접속해 본문(최대 3000자), 이미지 URL, 작성일을 포함하고 의미 없는 페이지를 걸러냄. false면 title/url/snippet만 반환(빠르지만 페이지 단위 필터링 없음)
- `maxAge` (string, 선택) — 최근 게시물만 반환. `"7d"`(일), `"2w"`(주), `"3m"`(개월), `"1y"`(년). DuckDuckGo 날짜 필터로 검색한 뒤, 페이지에서 찾은 작성일로 한 번 더 걸러냄. 기간 지정 시 사이트 홈페이지는 제외

출력:

```json
{
  "scrapedAt": { ... },
  "query": "...",
  "maxAge": "3m",
  "status": "OK | NO_RESULTS | LOW_RELEVANCE",
  "action": "RETRY_WITH_DIFFERENT_QUERY",
  "retryHint": { "message": "...", "suggestions": ["..."] },
  "results": [{ "title", "url", "snippet", "publishedAt", "content", "images": [{ "url", "alt" }] }],
  "skipped": [{ "url", "reason" }]
}
```

- `status`가 `OK`가 아니면(결과 없음 / 검색어와 관련성 낮음) `action`과 `retryHint`가 포함됩니다. 검색어를 바꿔 다시 호출하라는 신호입니다.
- `publishedAt`은 `YYYY-MM-DD` 형식이며 찾지 못하면 `null`입니다.
- `images`는 본문 영역 이미지(og:image 우선)의 절대 URL 목록입니다. 아이콘·로고·배너·추적 픽셀·SVG는 제외되며 최대 10개입니다.
- `skipped.reason`: `LOGIN_REQUIRED`, `ERROR_PAGE`, `REDIRECTED_AWAY`, `EMPTY_CONTENT`, `OUTDATED`, `NOT_AN_ARTICLE`, `IRRELEVANT`, `FETCH_FAILED`, `BLOCKED_BY_BOT_CHECK`

### `fetch_url`

지정한 링크(URL)에 직접 접속해 JavaScript 렌더링이 끝날 때까지 기다린 뒤 페이지 내용을 반환합니다. 검색 결과용 도메인 허용 목록은 적용되지 않습니다.

입력:
- `url` (string, 필수) — 접속할 주소. `example.com`처럼 프로토콜을 생략하면 https로 처리
- `maxChars` (number, 선택, 기본값 10000, 최대 100000) — 반환할 본문 텍스트 최대 길이

성공 시: `{ fetchedAt, ok: true, requestedUrl, finalUrl, status, title, publishedAt, content, truncated, images }`

실패 시: `{ fetchedAt, ok: false, requestedUrl, error: { code, message, retryable, httpStatus?, detail? } }`

| code | 의미 |
| --- | --- |
| `INVALID_URL` | URL 형식 오류, 브라우저가 막는 포트 |
| `UNSUPPORTED_PROTOCOL` | http/https가 아닌 프로토콜 |
| `DNS_NOT_RESOLVED` | 존재하지 않는 도메인 |
| `CONNECTION_REFUSED` / `CONNECTION_RESET` | 서버 연결 거부 / 연결 끊김 |
| `TIMEOUT` | 응답 시간 초과(15초) |
| `SSL_ERROR` | 인증서 오류 |
| `NO_INTERNET` | 인터넷 연결 없음 |
| `TOO_MANY_REDIRECTS` | 리다이렉트 반복 |
| `ABORTED` | 로딩 중단(파일 다운로드 링크 등) |
| `BLOCKED_BY_BOT_CHECK` | CAPTCHA/봇 확인 페이지 |
| `LOGIN_REQUIRED` | 로그인 페이지로 이동했거나 로그인 요구 화면 |
| `ERROR_PAGE` | HTTP 200이지만 내용이 404/삭제/비공개 안내 페이지 |
| `REDIRECTED_AWAY` | 특정 문서를 요청했는데 같은 사이트의 홈페이지로 이동 |
| `EMPTY_CONTENT` | 본문 텍스트가 사실상 없음 |
| `HTTP_BAD_REQUEST` / `HTTP_UNAUTHORIZED` / `HTTP_FORBIDDEN` / `HTTP_NOT_FOUND` / `HTTP_GONE` / `HTTP_RATE_LIMITED` | 400 / 401 / 403 / 404 / 410 / 429 |
| `HTTP_SERVICE_UNAVAILABLE` / `HTTP_SERVER_ERROR` / `HTTP_CLIENT_ERROR` | 502·503·504 / 그 외 5xx / 그 외 4xx |
| `BROWSER_ERROR` | 내부 브라우저 실행·통신 실패 |
| `UNKNOWN` | 분류되지 않은 오류(`detail`에 원본 메시지) |

### `get_current_time`

현재 날짜/시각을 반환합니다.

입력:
- `timeZone` (string, 선택) — IANA 타임존(예: `Asia/Seoul`). 생략하면 서버의 로컬 타임존.

출력: `{ iso, epochMs, timeZone, formatted }` 객체(JSON)

### `generate_random`

지정한 범위(양 끝 포함) 안에서 암호학적으로 안전한 난수를 하나 이상 생성합니다.

입력:
- `min` (number, 필수) — 하한(포함)
- `max` (number, 필수) — 상한(포함), `min` 이상이어야 함
- `count` (number, 선택, 기본값 1, 최대 100) — 생성할 개수

출력: 1개면 `{ value }`, 여러 개면 `{ values: [...] }` (JSON)

### `sha256_hash`

주어진 텍스트의 SHA-256 해시를 계산합니다.

입력:
- `text` (string, 필수) — 해시할 텍스트
- `encoding` (`"hex"` | `"base64"`, 선택, 기본값 `"hex"`)

출력: `{ algorithm, encoding, hash }` (JSON)

## Claude Desktop / Claude Code에 연결하기

`claude_desktop_config.json` (또는 MCP 설정 파일)에 아래처럼 등록합니다.

```json
{
  "mcpServers": {
    "browper": {
      "command": "node",
      "args": ["C:/Users/darik/Downloads/browper/dist/index.js"]
    }
  }
}
```

## 로컬 실행

```sh
npm start
```

stdio 기반 MCP 서버이므로 표준입출력을 통해 MCP 클라이언트와 통신합니다. 직접 터미널에서 실행하면 입력을 기다리며 멈춰 있는 것처럼 보이는 것이 정상입니다.

## 참고

- 검색 엔진으로 DuckDuckGo HTML 버전(`html.duckduckgo.com`)을 사용합니다.
- Puppeteer 브라우저 인스턴스는 서버 프로세스가 살아있는 동안 재사용되며, 프로세스 종료 시(SIGINT/SIGTERM) 자동으로 정리됩니다.
