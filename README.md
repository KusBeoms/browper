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
