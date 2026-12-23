# Contributing · 参与贡献

**English** · [中文](#中文说明)

Pull requests are welcome — bug fixes, new card types, an English web UI, better docs, ports to other agents.

## Run it locally

```bash
git clone https://github.com/<you>/decide.git && cd decide
DECIDE_HOME=/tmp/decide-dev python3 server/decide_server.py      # throwaway data dir
DECIDE_HOME=/tmp/decide-dev bin/decide open                       # the CLI finds the key there
DECIDE_HOME=/tmp/decide-dev bin/decide q "Does it work?" "Yes" "No"
```

The web page is plain HTML / CSS / JS in `web/app/`: edit, reload, done. The server turns `?v=dev` into a content hash, so open boards pick up your change within a minute.

## Before you open a pull request

```bash
python3 -m unittest discover -s tests -v     # server + CLI end to end
node --test tests/*.test.mjs                        # Claude Code hook logic (Node 20.3+)
```

Touching the web page? Run the browser checks too (needs `npm i playwright` somewhere; point `PW` at that folder, with a trailing slash):

```bash
python3 tests/dev.py --port 8898 --home /tmp/decide-web &             # throwaway board, password 123456; /__net?down=1 | cut=1 | kbps=50 fakes a bad line
node tests/web_flow.mjs http://localhost:8898 "$(cat /tmp/decide-web/key)" chromium      # offline, undo, sign-out, double taps, batch
python3 tests/dev.py --port 8899 --home /tmp/decide-say --auto &
node tests/note_gate.mjs http://localhost:8899 http://127.0.0.1:9899 "$(cat /tmp/decide-say/key)" chromium   # what you type is what gets sent
```

- GitHub Actions runs both suites on every pull request (Python 3.9 and 3.13, with and without Pillow; Node 22).
- Keep it dependency-free: the server and CLI use the Python standard library only; the web page has no build step.
- One topic per pull request; describe what the user sees change, and add a screenshot for UI changes.
- Changing card layout? Read `UI_RULES.md` first (layout priorities, fallback order, how to reproduce a layout bug before fixing it).
- Add or update a test when you change the API, the CLI or the hooks.
- Never commit keys, passwords, `data/` or real media.
- By submitting a pull request you agree that your contribution is licensed under the Apache License 2.0, like the rest of the project.

## Ideas

- English (and other languages) for the web UI
- More agent integrations (Codex, Gemini CLI, Cursor …) alongside the Claude Code hooks
- Ready-made `DECIDE_GEN_CMD` adapters for popular image APIs
- Docker image

---

## 中文说明

欢迎提 PR：修 bug、加新卡片类型、做英文界面、改文档、接别的 AI 工具都行。

**本地跑起来**：照上面的命令，用 `DECIDE_HOME=/tmp/decide-dev` 指一个临时数据目录，不会碰到你正在用的板。网页在 `web/app/`，纯 HTML / CSS / JS，改完刷新即可；`?v=dev` 由服务端换成内容哈希，开着的页面一分钟内自己换新版，不用手改版本号。

**提 PR 之前**：跑 `python3 -m unittest discover -s tests -v` 和 `node --test tests/*.test.mjs`，两套都要过。每个 PR 也会在 GitHub Actions 上自动跑（Python 3.9 和 3.13、装与不装 Pillow；Node 22）。

- 改了网页，再跑上面那两条浏览器核对（断网、撤回、连点、写话和选项各种点法）。
- 保持零依赖：服务端和命令行只用 Python 标准库，网页不引入构建步骤。
- 一个 PR 只做一件事，写清用户看到的变化，界面改动附截图。
- 改卡片版面之前先读 `UI_RULES.md`（版面规则、退路次序、先复现再改的流程）。
- 改了 API、命令行或钩子，就补或改对应的测试。
- 不要提交密钥、密码、`data/` 目录和真实素材。
- 提交 PR 即表示你同意贡献内容按 Apache License 2.0 授权，与项目其余部分一致。
