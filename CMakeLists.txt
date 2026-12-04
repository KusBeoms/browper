cmake_minimum_required(VERSION 3.24)
project(browper VERSION 2.0.0 LANGUAGES C CXX)

set(CMAKE_CXX_STANDARD 17)
set(CMAKE_CXX_STANDARD_REQUIRED ON)
set(CMAKE_MSVC_RUNTIME_LIBRARY "MultiThreaded$<$<CONFIG:Debug>:Debug>") # one exe, no VC++ redistributable
set(BUILD_SHARED_LIBS OFF)
if(NOT CMAKE_BUILD_TYPE AND NOT CMAKE_CONFIGURATION_TYPES)
  set(CMAKE_BUILD_TYPE Release)
endif()

include(FetchContent)

FetchContent_Declare(json
  URL https://github.com/nlohmann/json/releases/download/v3.12.0/json.tar.xz
  URL_HASH SHA256=42f6e95cad6ec532fd372391373363b62a14af6d771056dbfc86160e6dfff7aa
  DOWNLOAD_EXTRACT_TIMESTAMP ON)

set(LEXBOR_BUILD_SHARED OFF CACHE BOOL "" FORCE)
set(LEXBOR_BUILD_STATIC ON CACHE BOOL "" FORCE)
set(LEXBOR_INSTALL_HEADERS OFF CACHE BOOL "" FORCE)
FetchContent_Declare(lexbor
  URL https://github.com/lexbor/lexbor/archive/refs/tags/v3.0.0.tar.gz
  URL_HASH SHA256=eafaa79ef9871f0bbb1978eda8677d184f7ecdcaa203d7cd25b3f86e32c014c2
  DOWNLOAD_EXTRACT_TIMESTAMP ON)

FetchContent_MakeAvailable(json lexbor)

if(WIN32)
  # Windows has no libcurl to link against: build it, with the system's TLS and certificates (Schannel).
  foreach(option BUILD_CURL_EXE BUILD_LIBCURL_DOCS BUILD_MISC_DOCS ENABLE_CURL_MANUAL BUILD_TESTING BUILD_EXAMPLES
          CURL_USE_LIBPSL CURL_USE_LIBSSH2 USE_LIBIDN2 USE_NGHTTP2 CURL_ZLIB CURL_BROTLI CURL_ZSTD)
    set(${option} OFF CACHE STRING "" FORCE)
  endforeach()
  foreach(protocol DICT FILE FTP GOPHER IMAP IPFS LDAP LDAPS MQTT POP3 RTSP SMB SMTP TELNET TFTP WEBSOCKETS)
    set(CURL_DISABLE_${protocol} ON CACHE BOOL "" FORCE)
  endforeach()
  foreach(option CURL_USE_SCHANNEL USE_WIN32_IDN CURL_DISABLE_INSTALL CURL_STATIC_CRT)
    set(${option} ON CACHE BOOL "" FORCE)
  endforeach()
  FetchContent_Declare(curl
    URL https://github.com/curl/curl/releases/download/curl-8_23_0/curl-8.23.0.tar.xz
    URL_HASH SHA256=8dadd7d2536a314f982ad05a651b713f426bf7d02cc2c76cffb9796f2218e6c5
    DOWNLOAD_EXTRACT_TIMESTAMP ON)
  FetchContent_MakeAvailable(curl)
else()
  find_package(CURL REQUIRED) # Linux: libcurl4-openssl-dev or similar; macOS ships it
endif()
find_package(Threads REQUIRED)

add_library(browper_core STATIC src/http.cpp src/web.cpp)
target_include_directories(browper_core PUBLIC src ${lexbor_SOURCE_DIR}/source)
target_link_libraries(browper_core PUBLIC CURL::libcurl lexbor_static nlohmann_json::nlohmann_json Threads::Threads)
if(WIN32)
  target_link_libraries(browper_core PUBLIC ws2_32)
endif()
if(MSVC)
  target_compile_options(browper_core PUBLIC /utf-8 /W3)
endif()

add_executable(browper src/main.cpp)
target_link_libraries(browper PRIVATE browper_core)

enable_testing()
add_executable(browper_tests tests/tests.cpp)
target_link_libraries(browper_tests PRIVATE browper_core)
add_test(NAME browper_tests COMMAND browper_tests)
