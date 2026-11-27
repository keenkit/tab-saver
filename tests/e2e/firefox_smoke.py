"""Exercise the shipped Firefox ZIP in a disposable, headless Marionette session."""

from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import socket
import subprocess
import tempfile
import threading
import time
from uuid import uuid4


ROOT = Path(__file__).resolve().parents[2]
MANIFEST = json.loads((ROOT / "firefox/manifest.json").read_text(encoding="utf-8"))
ADDON_ID = MANIFEST["browser_specific_settings"]["gecko"]["id"]
ADDON_UUID = str(uuid4())
BROWSER = os.environ.get("FIREFOX_BIN", "/usr/bin/firefox")


class Marionette:
    def __init__(self, connection):
        self.stream = connection.makefile("rwb")
        self.sequence = 0
        assert self.receive()["marionetteProtocol"] == 3

    def receive(self):
        size = bytearray()
        while (byte := self.stream.read(1)) != b":":
            if not byte:
                raise EOFError("Firefox closed its Marionette connection")
            size.extend(byte)
        return json.loads(self.stream.read(int(size)))

    def send(self, name, **params):
        self.sequence += 1
        payload = json.dumps([0, self.sequence, name, params]).encode()
        self.stream.write(str(len(payload)).encode() + b":" + payload)
        self.stream.flush()
        marker, sequence, error, result = self.receive()
        assert (marker, sequence) == (1, self.sequence)
        if error:
            raise AssertionError(f"{name}: {error['error']} {error['message']}")
        return result

    def open_addon_page(self, page):
        self.send("Marionette:SetContext", value="chrome")
        self.send("WebDriver:ExecuteScript", script="""
gBrowser.selectedBrowser.loadURI(Services.io.newURI(arguments[0]), {
  triggeringPrincipal: Services.scriptSecurityManager.getSystemPrincipal(),
});
""", args=[f"moz-extension://{ADDON_UUID}/{page}"])
        self.send("Marionette:SetContext", value="content")
        for _ in range(40):
            if self.send("WebDriver:GetCurrentURL")["value"].endswith("/" + page):
                return
            time.sleep(0.25)
        raise AssertionError(f"Firefox did not open {page}")

    def source_tab(self, url):
        self.send("Marionette:SetContext", value="chrome")
        try:
            return self.execute("""
const [url, done] = arguments;
const browser = gBrowser.addTrustedTab(url, { inBackground: true }).linkedBrowser;
const expires = Date.now() + 4000;
const timer = setInterval(() => {
  if (browser.currentURI.spec === url || Date.now() >= expires) {
    clearInterval(timer);
    done(browser.currentURI.spec);
  }
}, 50);
""", url)
        finally:
            self.send("Marionette:SetContext", value="content")

    def has_tab(self, url):
        self.send("Marionette:SetContext", value="chrome")
        try:
            return self.send("WebDriver:ExecuteScript", script="""
return [...gBrowser.browsers].some((browser) => browser.currentURI.spec === arguments[0]);
""", args=[url])["value"]
        finally:
            self.send("Marionette:SetContext", value="content")

    def execute(self, script, *args):
        return self.send("WebDriver:ExecuteAsyncScript", script=script, args=args)["value"]

    def script(self, script, *args):
        return self.send("WebDriver:ExecuteScript", script=script, args=args)["value"]

    def switch(self, handle):
        self.send("WebDriver:SwitchToWindow", handle=handle, focus=True)

    def wait_for_status(self, expected):
        result = self.execute("""
const [expected, done] = arguments;
const expires = Date.now() + 4000;
const timer = setInterval(() => {
  const result = document.querySelector('#status').textContent;
  if (result === expected || Date.now() >= expires) {
    clearInterval(timer);
    done(result);
  }
}, 25);
""", expected)
        assert result == expected, result

    def resolve_beforeunload(self, leave):
        for _ in range(40):
            try:
                self.send("WebDriver:GetAlertText")
            except AssertionError as error:
                if "no such alert" not in str(error):
                    raise
                time.sleep(0.05)
                continue
            self.send("WebDriver:AcceptAlert" if leave else "WebDriver:DismissAlert")
            return
        raise AssertionError("Firefox did not display the beforeunload prompt")


def connect(port, browser):
    deadline = time.monotonic() + 25
    while time.monotonic() < deadline:
        if browser.poll() is not None:
            raise RuntimeError("Firefox exited before opening its test connection")
        try:
            return socket.create_connection(("127.0.0.1", port), timeout=10)
        except ConnectionRefusedError:
            time.sleep(0.25)
    raise TimeoutError("Firefox did not open its test connection")


class WebFixture(BaseHTTPRequestHandler):
    def do_GET(self):
        self.send_response(200)
        self.send_header("Content-Type", "text/html; charset=utf-8")
        self.end_headers()
        self.wfile.write(b"<!doctype html><title>KeenKit Firefox fixture</title>")
        if self.path == "/beforeunload":
            self.wfile.write(b"""<button>Enable leave prompt</button>
<script>
document.querySelector('button').onclick = () => {
  addEventListener('beforeunload', (event) => {
    event.preventDefault();
    event.returnValue = '';
  });
  document.querySelector('button').textContent = 'Prompt enabled';
};
</script>""")

    def log_message(self, *args):
        pass


def verify_explicit_close(client):
    with ThreadingHTTPServer(("127.0.0.1", 0), WebFixture) as server:
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            url = f"http://127.0.0.1:{server.server_port}/fixture"
            assert client.source_tab(url) == url
            result = client.execute("""
const [button, expected, done] = arguments;
document.querySelector(button).click();
const expires = Date.now() + 4000;
const timer = setInterval(() => {
  const result = document.querySelector('#status').textContent;
  if (result === expected || Date.now() >= expires) {
    clearInterval(timer);
    done(result);
  }
}, 50);
""", "#save-all", "Saved 1 tab. Your tabs are still open.")
            assert result == "Saved 1 tab. Your tabs are still open.", result
            assert client.has_tab(url)
            result = client.execute("""
const done = arguments[0];
document.querySelector('#close-saved').click();
const expires = Date.now() + 4000;
const timer = setInterval(() => {
  const result = document.querySelector('#status').textContent;
  if (result || Date.now() >= expires) {
    clearInterval(timer);
    done(result);
  }
}, 50);
""")
            assert result == "Closed 1 tab. 0 tabs kept open.", result
            assert not client.has_tab(url)
            verify_beforeunload(client, f"http://127.0.0.1:{server.server_port}/beforeunload")
        finally:
            server.shutdown()
            thread.join()


def verify_beforeunload(client, url):
    """T16 packaged Firefox reports both Stay and Leave consistently in both views."""
    popup = client.send("WebDriver:GetWindowHandle")["value"]
    handles = set(client.send("WebDriver:GetWindowHandles"))
    keeper, = handles - {popup}
    assert client.source_tab(url) == url
    source, = set(client.send("WebDriver:GetWindowHandles")) - handles
    client.switch(source)
    button = client.send("WebDriver:FindElement", using="css selector", value="button")["value"]
    client.send("WebDriver:ElementClick", id=button["element-6066-11e4-a52e-4f735466cecf"])
    assert client.script("return document.querySelector('button').textContent") == "Prompt enabled"

    for leave in (False, True):
        client.switch(popup)
        client.script("document.querySelector('#save-all').click()")
        client.wait_for_status("Saved 1 tab. Your tabs are still open.")
        client.script("setTimeout(() => document.querySelector('#close-saved').click(), 250)")
        client.switch(source)
        client.resolve_beforeunload(leave)
        client.switch(popup)
        feedback = ("Closed 1 tab. 0 tabs kept open." if leave else
                    "Closed 0 tabs. 1 tab kept open (1 could not be closed).")
        client.wait_for_status(feedback)
        assert client.has_tab(url) is not leave
        client.switch(keeper)
        client.wait_for_status(feedback)
    print("T16 packaged Firefox reports both Stay and Leave consistently in both views.")


def verify(client, profile, archive):
    # Marionette automatically accepts beforeunload in a classic-only session.
    session = client.send("WebDriver:NewSession", webSocketUrl=True, unhandledPromptBehavior={
        "default": "ignore", "beforeUnload": "ignore",
    })
    capabilities = session["capabilities"]
    assert capabilities["webSocketUrl"].startswith("ws://127.0.0.1:")
    print("Firefox", capabilities["browserVersion"])
    client.send("Addon:Install", path=str(archive), temporary=True)
    client.open_addon_page("saved.html")
    result = client.execute("""
const done = arguments[0];
async function verify() {
  const query = (selector) => document.querySelector(selector);
  for (let attempt = 0; query('#library-view')?.hidden !== false && attempt < 80; attempt++) {
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  const result = {
    summary: query('#summary').textContent,
    css: getComputedStyle(query('.brand')).display,
    icon: query('.brand img').naturalWidth,
  };
  query('#transfer').click();
  result.open = query('#transfer-dialog').open;
  const violation = new Promise((resolve) => {
    document.addEventListener('securitypolicyviolation', (event) => resolve(event.effectiveDirective), { once: true });
  });
  const img = document.createElement('img');
  document.body.append(img);
  img.src = 'https://example.invalid/csp-probe.png';
  result.blocked = await violation;
  img.remove();
  query('#export-json').click();
  query('#transfer-dialog form button').click();
  result.closed = !query('#transfer-dialog').open;
  return result;
}
verify().then(done, (error) => done({ error: error.message }));
""")
    assert result == {"summary": "0 tabs in 0 groups", "css": "flex", "icon": 48,
                      "open": True, "blocked": "img-src", "closed": True}, result
    download = profile / "keenkit-tab-saver.json"
    for _ in range(40):
        if download.exists():
            try:
                backup = json.loads(download.read_text())
                break
            except json.JSONDecodeError:
                pass
        time.sleep(0.25)
    else:
        raise AssertionError("Firefox did not export a valid JSON file")
    assert backup["format"] == "keenkit-tab-saver" and backup["groups"] == []
    client.open_addon_page("popup.html")
    result = client.execute("""
const done = arguments[0];
async function verify() {
  for (let attempt = 0; document.querySelector('#summary')?.textContent !== '0 saved tabs in 0 groups' && attempt < 80; attempt++) {
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return [document.querySelector('#summary').textContent, document.querySelector('#close-saved').hidden];
}
verify().then(done);
""")
    assert result == ["0 saved tabs in 0 groups", True], result
    verify_explicit_close(client)
    print("Firefox ZIP installed. Explicit save and close, packaged CSS/icon, dialog, Blob export and CSP passed.")


def main():
    assert "DISPLAY" not in os.environ
    archive = ROOT / "dist" / f"tab-saver-firefox-{MANIFEST['version']}.zip"
    if not archive.is_file():
        raise SystemExit(f"Missing {archive}. Pack Firefox as described in README.md.")
    with socket.socket() as listener:
        listener.bind(("127.0.0.1", 0))
        port = listener.getsockname()[1]
    with tempfile.TemporaryDirectory(dir=ROOT, prefix=".qa-profile-firefox-") as scratch:
        profile = Path(scratch)
        preferences = {
            "marionette.port": port,
            "extensions.webextensions.uuids": json.dumps({ADDON_ID: ADDON_UUID}),
            "browser.download.folderList": 2,
            "browser.download.dir": str(profile),
            "browser.download.useDownloadDir": True,
            "browser.download.alwaysOpenPanel": False,
        }
        (profile / "user.js").write_text("".join(
            f"user_pref({json.dumps(name)}, {json.dumps(value)});\n"
            for name, value in preferences.items()
        ))
        cache = profile / "cache"
        cache.mkdir()
        config = profile / "config"
        config.mkdir()
        data = profile / "data"
        data.mkdir()
        runtime = profile / "runtime"
        runtime.mkdir(mode=0o700)
        with (profile / "firefox.log").open("w+") as log:
            browser = subprocess.Popen(
                [BROWSER, "-headless", "--no-remote", "--profile", str(profile), "--marionette",
                 "--remote-debugging-port=0", "--remote-allow-system-access", "about:blank"],
                stdout=log, stderr=log,
                env={**os.environ, "XDG_CACHE_HOME": str(cache), "XDG_CONFIG_HOME": str(config), "XDG_DATA_HOME": str(data),
                     "XDG_RUNTIME_DIR": str(runtime)},
            )
            try:
                with connect(port, browser) as connection:
                    verify(Marionette(connection), profile, archive)
            except Exception:
                log.seek(0)
                print(log.read())
                raise
            finally:
                browser.terminate()
                try:
                    browser.wait(timeout=10)
                except subprocess.TimeoutExpired:
                    browser.kill()
                    browser.wait()


if __name__ == "__main__":
    main()
