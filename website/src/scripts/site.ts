const menu = document.querySelector<HTMLDetailsElement>(".nav-menu");
menu?.addEventListener("click", (event) => {
  if (event.target instanceof HTMLAnchorElement) menu.open = false;
});

// The mark in the header is a flywheel. Scrolling pushes it, it coasts, and it carries more speed further down the page.
const mark = document.querySelector<SVGElement>(".brand svg");
if (mark !== null && document.documentElement.classList.contains("sketching")) {
  let angle = 0;
  let speed = 0;
  let lastY = window.scrollY;
  const coast = () => {
    angle = (angle + speed) % 360;
    mark.style.rotate = `${angle}deg`;
    speed *= 0.975;
    if (speed > 0.05) requestAnimationFrame(coast);
    else speed = 0;
  };
  window.addEventListener("scroll", () => {
    const wasStill = speed === 0;
    const depth = window.scrollY / Math.max(1, document.documentElement.scrollHeight - window.innerHeight);
    speed = Math.min(6 + 18 * depth, speed + 0.02 * Math.abs(window.scrollY - lastY));
    lastY = window.scrollY;
    if (wasStill && speed > 0) requestAnimationFrame(coast);
  }, { passive: true });
}

const installWidgets = document.querySelectorAll<HTMLElement>(".install");

for (const widget of installWidgets) {
  const tabs = [...widget.querySelectorAll<HTMLButtonElement>('[role="tab"]')];

  const select = (tab: HTMLButtonElement, focus: boolean) => {
    for (const candidate of tabs) {
      const panelId = candidate.getAttribute("aria-controls");
      const panel = panelId === null ? null : document.getElementById(panelId);
      const selected = candidate === tab;
      candidate.setAttribute("aria-selected", String(selected));
      candidate.tabIndex = selected ? 0 : -1;
      if (panel instanceof HTMLElement) panel.hidden = !selected;
    }
    if (focus) tab.focus();
  };

  // The server renders every platform command visible so the page reads
  // without JavaScript; enhancement collapses them into one tabbed row.
  const initial = tabs.find((tab) => tab.getAttribute("aria-selected") === "true");
  if (initial !== undefined) select(initial, false);

  tabs.forEach((tab, index) => {
    tab.addEventListener("click", () => select(tab, false));
    tab.addEventListener("keydown", (event) => {
      const target =
        event.key === "ArrowRight"
          ? tabs[(index + 1) % tabs.length]
          : event.key === "ArrowLeft"
            ? tabs[(index - 1 + tabs.length) % tabs.length]
            : event.key === "Home"
              ? tabs[0]
              : event.key === "End"
                ? tabs[tabs.length - 1]
                : undefined;
      if (target === undefined) return;
      event.preventDefault();
      select(target, true);
    });
  });

  const status = widget.querySelector<HTMLElement>(".copy-status");
  for (const button of widget.querySelectorAll<HTMLButtonElement>(".copy-btn")) {
    button.addEventListener("click", async () => {
      const code = button.closest('[role="tabpanel"]')?.querySelector("code");
      if (code === null || code === undefined) return;

      let message = "Copied";
      try {
        await navigator.clipboard.writeText((code.textContent ?? "").replace(/^[$>]\s*/, ""));
      } catch {
        message = "Copy failed";
      }
      if (status === null) return;
      status.textContent = message;
      window.setTimeout(() => {
        status.textContent = "";
      }, 1500);
    });
  }
}