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

검색어로 웹을 검색하고 결과를 스크래핑해서 반환합니다.

입력:
- `query` (string, 필수) — 검색할 문자열
- `maxResults` (number, 선택, 기본값 5, 최대 20) — 반환할 최대 결과 수
- `fetchContent` (boolean, 선택, 기본값 false) — true면 각 결과 페이지에 직접 접속해 본문 텍스트(최대 3000자)까지 포함

출력: `{ title, url, snippet, content? }` 객체 배열(JSON)

### `fetch_url`

지정한 링크(URL)에 직접 접속해 페이지 내용을 반환합니다. 검색 결과용 도메인 허용 목록은 적용되지 않습니다.

입력:
- `url` (string, 필수) — 접속할 주소. `example.com`처럼 프로토콜을 생략하면 https로 처리
- `maxChars` (number, 선택, 기본값 10000, 최대 100000) — 반환할 본문 텍스트 최대 길이

성공 시: `{ fetchedAt, ok: true, requestedUrl, finalUrl, status, title, content, truncated }`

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
