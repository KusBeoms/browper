# browper

브라우저 없이 웹을 검색하고 페이지를 읽는 MCP 서버입니다. C++17, 실행 파일 하나, stdio.

DuckDuckGo의 HTML 페이지를 검색하고, DuckDuckGo가 요청을 막으면 Bing으로 검색합니다.

## 빌드

CMake 3.24 이상과 C++17 컴파일러가 필요합니다. 처음 구성할 때 라이브러리 소스를 내려받습니다(버전과 해시 고정).

| 운영체제 | 준비 | HTTP/TLS |
|---|---|---|
| Windows | Visual Studio 2022 (C++) | libcurl 을 함께 빌드, Schannel |
| Linux | `g++ cmake libcurl4-openssl-dev` | 시스템 libcurl |
| macOS | Xcode 명령줄 도구, CMake | 시스템 libcurl |

```sh
cmake -S . -B build
cmake --build build --config Release
ctest --test-dir build -C Release
```

결과: `build/Release/browper.exe` (Windows), `build/browper` (Linux, macOS). Windows 실행 파일은 Visual C++ 재배포 패키지 없이 실행됩니다. macOS 빌드는 아직 확인하지 않았습니다.

## 도구

| 도구 | 입력 | 내용 |
|---|---|---|
| `web_search` | `query`, `maxAge`(`7d`, `2w`, `3m`, `1y`), `maxChars`(기본 12000) | 검색하고 상위 3개 페이지를 읽어, 번호를 붙인 제목·주소·날짜·본문을 글로 반환. 나머지 결과는 요약만 |
| `fetch_url` | `url`, `maxChars`(기본 10000) | 페이지 하나를 글로 반환 |

- 결과 순서: 사이트 첫 화면은 뒤로, 그다음 검색어가 제목·요약에 많이 맞는 순, 같으면 신뢰 도메인(`src/web.cpp` 의 `isTrusted`) 먼저. 신뢰 도메인이 아닌 결과를 버리지는 않습니다.
- `blog.naver.com` 글은 `m.blog.naver.com` 으로 읽습니다.
- 로그인, 오류, 다른 곳으로 이동, 빈 페이지는 본문으로 쓰지 않습니다.

## MCP 등록

```json
{ "mcpServers": { "browper": { "command": "C:/Project/browper/build/Release/browper.exe" } } }
```

## 보안

- `http`, `https` 만 접속합니다. 이름 해석과 이동(최대 5번) 뒤의 실제 주소가 루프백, 사설망, 링크 로컬이면 접속하지 않습니다.
- 그 검사를 지키기 위해 프록시를 쓰지 않습니다.
- 페이지당 2MB 까지만 받습니다.
- 반환하는 글은 외부 웹의 글입니다. 쓰는 쪽에서 지시가 아닌 데이터로 다뤄야 합니다.

## 한계

- JavaScript 를 실행하지 않아, 스크립트가 그리는 내용은 읽지 못합니다.
- 검색 페이지를 읽는 방식이라 사이트 구조가 바뀌거나 요청을 막으면 실패할 수 있습니다. Bing 대체 경로는 한국어 여러 낱말 검색에서 관련 없는 결과를 주기도 합니다.

## 이전 버전

TypeScript + Puppeteer 로 만든 1.x 는 커밋 `5cf73c6` 에 있습니다.

## 라이선스 고지

`THIRD_PARTY_NOTICES.md`
