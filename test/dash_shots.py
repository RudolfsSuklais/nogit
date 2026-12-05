"""Screenshot + behaviour check for the kopa dashboard against test/mock-dash-server.js.
Usage: python3 test/dash_shots.py [port]
"""
import json, os, sys, urllib.request
from playwright.sync_api import sync_playwright

PORT = int(sys.argv[1]) if len(sys.argv) > 1 else 4599
URL = f"http://127.0.0.1:{PORT}/?token=test"
OUT = os.path.join(os.path.dirname(__file__), "shots")
os.makedirs(OUT, exist_ok=True)
for f in os.listdir(OUT):
    if f.endswith(".png"):
        os.remove(os.path.join(OUT, f))
errors = []

expected_net = []
def watch(page):
    def on_console(m):
        if m.type not in ("error", "warning"): return
        # the lost-connection scenario makes the browser itself log failed WebSocket attempts
        (expected_net if "WebSocket connection to" in m.text else errors).append(f"console.{m.type}: {m.text}")
    page.on("console", on_console)
    page.on("pageerror", lambda e: errors.append(f"pageerror: {e}"))

def received():
    return json.loads(urllib.request.urlopen(f"http://127.0.0.1:{PORT}/received").read())

with sync_playwright() as p:
    b = p.chromium.launch(executable_path="/usr/bin/google-chrome", headless=True, args=["--no-sandbox"])

    # ---------- desktop ----------
    ctx = b.new_context(viewport={"width": 1440, "height": 900}, device_scale_factor=1)
    page = ctx.new_page(); watch(page)
    page.goto(URL)
    page.wait_for_timeout(3300)
    page.screenshot(path=f"{OUT}/desktop-conflict.png")
    page.wait_for_timeout(1800)
    page.screenshot(path=f"{OUT}/desktop-latest.png")
    print("header mode after remote change:", page.evaluate("[...document.querySelectorAll('header [data-cmode] button.on')].map(b=>b.dataset.v).join(',')"))
    page.wait_for_timeout(5000)  # let toasts expire
    page.screenshot(path=f"{OUT}/desktop.png")
    syncs = page.evaluate("[...document.querySelectorAll('#feed .ev .s')].filter(n=>n.textContent.includes('jobs.ts')).length")
    print("jobs.ts sync rows after ~10s (collapsed, expect 1-2):", syncs)

    # composer: pick session chip, send
    page.click('#targets [data-target="s:bbb1"]')
    page.fill("#msg", "Jāni, pogu es jau daru sarkanu")
    page.keyboard.press("Enter")
    page.wait_for_timeout(400)
    msgs = [r for r in received() if r.get("t") == "message"]
    print("composer frame OK:", {"t": "message", "to": {"sessionKey": "bbb1"}, "text": "Jāni, pogu es jau daru sarkanu"} in msgs)
    # card click selects the session as target
    page.click('.card[data-key="aaa1"]')
    page.wait_for_timeout(300)
    print("card click target:", page.evaluate("document.querySelector('#targets .tchip.on').dataset.target"))
    page.click('#targets [data-target="all"]')
    page.fill("#msg", "Visiem: pusdienas 13:00")
    page.click("#send")
    page.wait_for_timeout(300)
    msgs = [r for r in received() if r.get("t") == "message"]
    print("all frame OK:", {"t": "message", "to": {"all": True}, "text": "Visiem: pusdienas 13:00"} in msgs)
    page.click('#targets [data-target="u:janis"]')
    page.wait_for_timeout(200)
    page.screenshot(path=f"{OUT}/desktop-message.png")

    # conflict mode
    page.click('header [data-cmode] button[data-v="off"]')
    page.wait_for_timeout(300)
    sets = [r for r in received() if r.get("t") == "settings"]
    print("settings frame OK:", {"t": "settings", "conflictMode": "off"} in sets)
    print("header mode after click:", page.evaluate("[...document.querySelectorAll('header [data-cmode] button.on')].map(b=>b.dataset.v).join(',')"))
    page.click("#onlyConf")
    page.wait_for_timeout(300)
    page.screenshot(path=f"{OUT}/desktop-only-conflicts.png")
    ctx.close()

    # ---------- phone ----------
    ctx = b.new_context(viewport={"width": 390, "height": 844}, device_scale_factor=2, is_mobile=True, has_touch=True)
    page = ctx.new_page(); watch(page)
    page.goto(URL)
    page.wait_for_timeout(3300)
    page.screenshot(path=f"{OUT}/phone-conflict.png")
    page.wait_for_timeout(1800)
    for t in page.query_selector_all('.toast'):
        try: t.click()
        except Exception: pass
    page.wait_for_timeout(450)
    page.screenshot(path=f"{OUT}/phone-sessions.png")
    print("phone mode:", page.evaluate("[...document.querySelectorAll('.cmode-phone button.on')].map(b=>b.dataset.v).join(',')"))
    page.click('#tabs button[data-view="feed"]')
    page.wait_for_timeout(600)
    page.screenshot(path=f"{OUT}/phone-feed.png")
    ctx.close()

    # ---------- join screen (invited person) ----------
    JOIN = f"http://127.0.0.1:{PORT}/?token=test&invite=janis&mock=join"
    ctx = b.new_context(viewport={"width": 1440, "height": 900}, permissions=["clipboard-read", "clipboard-write"])
    page = ctx.new_page(); watch(page)
    page.goto(JOIN)
    page.wait_for_selector("#join.ready")
    page.wait_for_timeout(900)
    page.screenshot(path=f"{OUT}/join-desktop.png")
    print("join command:", page.inner_text("#jCode"))
    page.click("#jCopy")
    page.wait_for_timeout(250)
    print("copied == command:", page.evaluate("navigator.clipboard.readText()") == page.inner_text("#jCode"), "| button:", page.inner_text("#jCopy"))
    page.screenshot(path=f"{OUT}/join-desktop-copied.png")
    page.click("#jOs")
    print("windows command:", page.inner_text("#jCode"), "| label:", page.inner_text("#jLabel"), "| toggle:", page.inner_text("#jOs"))
    page.click("#jOs")
    page.click(".j-what summary")
    page.wait_for_timeout(250)
    page.screenshot(path=f"{OUT}/join-desktop-details.png")
    page.click(".j-what summary")
    page.wait_for_selector("#join.joined", timeout=9000)
    page.wait_for_timeout(1000)
    page.screenshot(path=f"{OUT}/join-desktop-success.png")
    page.wait_for_timeout(1500)
    print("after join: url =", page.url.replace(f"http://127.0.0.1:{PORT}", ""), "| join visible:", page.is_visible("#join"), "| banner:", page.is_visible("#invite"))
    page.screenshot(path=f"{OUT}/join-desktop-after.png")
    ctx.close()

    ctx = b.new_context(viewport={"width": 390, "height": 844}, device_scale_factor=2, is_mobile=True, has_touch=True)
    page = ctx.new_page(); watch(page)
    page.goto(JOIN)
    page.wait_for_selector("#join.ready")
    page.wait_for_timeout(900)
    page.screenshot(path=f"{OUT}/join-phone.png")
    page.wait_for_selector("#join.joined", timeout=9000)
    page.wait_for_timeout(1000)
    page.screenshot(path=f"{OUT}/join-phone-success.png")
    ctx.close()

    # already connected when the link is opened -> straight to the panel
    ctx = b.new_context(viewport={"width": 1440, "height": 900})
    page = ctx.new_page(); watch(page)
    page.goto(f"http://127.0.0.1:{PORT}/?token=test&invite=janis")
    page.wait_for_timeout(900)
    print("already online: join visible:", page.is_visible("#join"), "| url:", page.url.replace(f"http://127.0.0.1:{PORT}", ""))
    ctx.close()

    # ---------- host banner ----------
    ctx = b.new_context(viewport={"width": 1440, "height": 900}, permissions=["clipboard-read", "clipboard-write"])
    page = ctx.new_page(); watch(page)
    page.goto(f"http://127.0.0.1:{PORT}/?token=test&mock=join")
    page.wait_for_timeout(1500)
    page.screenshot(path=f"{OUT}/host-banner.png")
    page.fill("#iName", "Janis")
    page.click("#iCopy")
    page.wait_for_timeout(250)
    print("host link:", page.evaluate("navigator.clipboard.readText()"), "| shown:", page.inner_text("#iLink"))
    page.screenshot(path=f"{OUT}/host-banner-copied.png")
    page.wait_for_timeout(5200)
    print("after partner online: banner visible:", page.is_visible("#invite"), "| toast:", page.inner_text("#toasts").replace("\n", " / "))
    page.screenshot(path=f"{OUT}/host-partner-online.png")
    ctx.close()
    ctx = b.new_context(viewport={"width": 390, "height": 844}, device_scale_factor=2, is_mobile=True, has_touch=True)
    page = ctx.new_page(); watch(page)
    page.goto(f"http://127.0.0.1:{PORT}/?token=test&mock=solo")
    page.wait_for_timeout(1200)
    page.screenshot(path=f"{OUT}/host-banner-phone.png")
    ctx.close()

    # ---------- empty state + token gate ----------
    ctx = b.new_context(viewport={"width": 1440, "height": 900})
    page = ctx.new_page(); watch(page)
    page.goto(f"http://127.0.0.1:{PORT}/?token=test&name=empty")
    page.wait_for_timeout(700)
    page.screenshot(path=f"{OUT}/desktop-empty.png")
    ctx.close()
    ctx = b.new_context(viewport={"width": 1440, "height": 900})
    page = ctx.new_page(); watch(page)
    page.goto(f"http://127.0.0.1:{PORT}/")
    page.wait_for_timeout(400)
    page.screenshot(path=f"{OUT}/gate.png")
    ctx.close()

    # ================= round 3: many sessions, states, volume =================
    def ctx_desktop(**kw):
        return b.new_context(viewport={"width": 1440, "height": 900}, device_scale_factor=1, **kw)
    def ctx_phone():
        return b.new_context(viewport={"width": 390, "height": 844}, device_scale_factor=2, is_mobile=True, has_touch=True)
    def open_page(ctx, mock, wait=2200, extra=""):
        page = ctx.new_page(); watch(page)
        page.goto(f"http://127.0.0.1:{PORT}/?token=test&mock={mock}{extra}")
        page.wait_for_timeout(wait)
        return page

    # ---------- many: 2 x 6 ----------
    ctx = ctx_desktop(); page = open_page(ctx, "many")
    print("many: cards", page.locator(".card").count(), "| idle rows", page.locator(".irow").count(), "| idle heads:", page.locator(".idle-head").all_inner_texts())
    page.screenshot(path=f"{OUT}/many-desktop.png")
    page.locator(".idle-head").first.click()          # expand anna's waiting list
    page.locator(".helpers-t").first.click()          # expand the helpers
    page.wait_for_timeout(1500)                       # an3 wakes up at 2.6 s: row -> card
    print("many after wake: cards", page.locator(".card").count(), "| an3 is a card:", page.locator('.card[data-key="an3"]').count() == 1)
    page.screenshot(path=f"{OUT}/many-desktop-expanded.png")
    page.locator(".irow").first.click()
    page.wait_for_timeout(250)
    print("many: idle row click target:", page.evaluate("document.querySelector('#targets .tchip.on').dataset.target"))
    ctx.close()
    ctx = ctx_phone(); page = open_page(ctx, "many")
    page.screenshot(path=f"{OUT}/many-phone.png")
    page.locator("#pswitch .pchip").nth(1).click()
    page.wait_for_timeout(1800)
    print("many phone: switcher active:", page.evaluate("(document.querySelector('#pswitch .pchip.on')||{dataset:{}}).dataset.user"))
    page.screenshot(path=f"{OUT}/many-phone-second.png")
    ctx.close()

    # ---------- crowd: 4 x 3 ----------
    ctx = ctx_desktop(); page = open_page(ctx, "crowd")
    print("crowd: people", page.locator(".person").count(), "| cards", page.locator(".card").count(), "| heads:", page.locator(".idle-head").all_inner_texts())
    page.screenshot(path=f"{OUT}/crowd-desktop.png")
    ctx.close()
    ctx = b.new_context(viewport={"width": 1920, "height": 1080}); page = open_page(ctx, "crowd")
    page.screenshot(path=f"{OUT}/crowd-wide.png")
    ctx.close()
    ctx = ctx_phone(); page = open_page(ctx, "crowd")
    page.screenshot(path=f"{OUT}/crowd-phone.png")
    ctx.close()

    # ---------- offline person ----------
    ctx = ctx_desktop(); page = open_page(ctx, "offline", 1500)
    print("offline:", page.locator(".person.off .st").all_inner_texts(), "| pills:", page.locator(".person.off .status").all_inner_texts())
    page.screenshot(path=f"{OUT}/offline-desktop.png")
    ctx.close()
    ctx = ctx_phone(); page = open_page(ctx, "offline", 1500)
    page.screenshot(path=f"{OUT}/offline-phone.png")
    ctx.close()

    # ---------- lost connection -> stale link -> back ----------
    ctx = ctx_desktop(); page = open_page(ctx, "lost-connection", 4600)   # dropped at 2.5 s
    print("lost: bar:", page.inner_text("#net"), "| body:", page.evaluate("document.body.className"))
    page.screenshot(path=f"{OUT}/lost-desktop.png")
    page.evaluate("(() => { const d = Date.now; Date.now = () => d() + 21000; })()")   # pretend 21 s have passed
    page.wait_for_timeout(1300)
    print("stale: bar:", page.inner_text("#net"))
    page.screenshot(path=f"{OUT}/stale-desktop.png")
    page.wait_for_function("document.getElementById('conn').textContent === 'Live'", timeout=15000)
    page.wait_for_timeout(1200)
    print("back: body:", repr(page.evaluate("document.body.className")), "| pill:", page.inner_text("#conn"))
    ctx.close()
    ctx = ctx_phone(); page = open_page(ctx, "lost-connection", 4600)
    page.screenshot(path=f"{OUT}/lost-phone.png")
    ctx.close()

    # ---------- burst: 30 visible events / s ----------
    ctx = ctx_desktop(); page = open_page(ctx, "burst", 1500)
    frames = page.evaluate("""() => new Promise((res) => {
      const d = []; let last = performance.now(); const t0 = last;
      function f(t) { d.push(t - last); last = t; if (t - t0 < 4000) requestAnimationFrame(f); else { d.sort((a, b) => a - b); res({ n: d.length, p50: d[d.length >> 1], p95: d[Math.floor(d.length * .95)], max: d[d.length - 1], long: d.filter((x) => x > 50).length }); } }
      requestAnimationFrame(f);
    })""")
    print("burst frames over 4 s:", {k: round(v, 1) for k, v in frames.items()}, "| feed rows:", page.locator("#feed .ev").count(),
          "| sync rows:", page.evaluate("[...document.querySelectorAll('#feed .ev .s')].filter(n=>n.textContent.includes('nomainīja')).map(n=>n.textContent).slice(0,3)"))
    page.screenshot(path=f"{OUT}/burst-desktop.png")
    page.click("#onlyConf"); page.wait_for_timeout(300)
    print("burst only conflicts rows:", page.locator("#feed .ev").count())
    ctx.close()

    # ---------- cancel: waiting -> AI clears one -> person answers the other ----------
    ctx = ctx_desktop(); page = open_page(ctx, "cancel", 4200)
    print("cancel t=4.2s: title:", page.title(), "| waiting pills:", page.locator(".status.wait").count(), "| favicon badge:", "E8890C" in page.evaluate("decodeURIComponent(document.getElementById('fav').href)"))
    page.screenshot(path=f"{OUT}/cancel-waiting.png")
    page.wait_for_timeout(1800)   # c2 cancelled at 5.2 s
    print("cancel t=6s: title:", page.title(), "| waiting pills:", page.locator(".status.wait").count(), "| cancelled rows:", page.locator("#feed .ev.cancelled").count())
    page.screenshot(path=f"{OUT}/cancel-cleared.png")
    page.wait_for_timeout(1800)   # c1 answered at 7 s
    print("cancel t=7.8s: title:", page.title(), "| waiting pills:", page.locator(".status.wait").count(), "| favicon badge:", "E8890C" in page.evaluate("decodeURIComponent(document.getElementById('fav').href)"))
    # keyboard: "/" focuses the message box, Enter sends
    page.keyboard.press("/"); page.keyboard.type("Sarunāts, poga paliek sarkana"); page.keyboard.press("Enter")
    page.wait_for_timeout(350)
    msgs = [r for r in received() if r.get("t") == "message"]
    print("keyboard / + Enter sends:", {"t": "message", "to": {"all": True}, "text": "Sarunāts, poga paliek sarkana"} in msgs, "| focus:", page.evaluate("document.activeElement.id"))
    page.keyboard.press("Tab"); page.keyboard.press("Tab")
    page.screenshot(path=f"{OUT}/cancel-answered.png")
    ctx.close()
    ctx = ctx_phone(); page = open_page(ctx, "cancel", 4200)
    for t in page.query_selector_all('.toast'):
        try: t.click()
        except Exception: pass
    page.wait_for_timeout(450)
    page.screenshot(path=f"{OUT}/cancel-phone.png")
    ctx.close()

    # reduced motion + keyboard focus ring
    ctx = b.new_context(viewport={"width": 1440, "height": 900}, reduced_motion="reduce"); page = open_page(ctx, "many", 1500)
    page.keyboard.press("Tab"); page.keyboard.press("Tab"); page.keyboard.press("Tab"); page.keyboard.press("Tab")
    print("reduced motion: ring animation:", page.evaluate("getComputedStyle(document.querySelector('.person.working .person-head .av'), '::after').display"),
          "| focused:", page.evaluate("document.activeElement.className"))
    page.screenshot(path=f"{OUT}/focus-ring.png")
    ctx.close()
    b.close()

print("errors:", errors if errors else "none", "| expected failed-WebSocket logs during the outage:", len(expected_net))
