/* global URL */
// Generate dependency-free SubApp assets from the same pinned Lucide release as the desktop UI.
import { readFile, writeFile } from "node:fs/promises"
import { fileURLToPath } from "node:url"

const names = {
  terminal: "square-terminal", plus: "plus", refresh: "refresh-ccw", branch: "git-branch",
  globe: "globe", user: "user-round", folder: "folder", check: "check", x: "x",
  clock: "clock-3", spinner: "loader-circle", alert: "circle-exclamation-point", file: "file-text",
  chevron: "chevron-down", send: "arrow-up", log: "clipboard-list", edit: "pencil",
  trash: "trash", copy: "copy", external: "external-link", arrowUp: "arrow-up",
  arrowDown: "arrow-down", arrowUpDown: "arrow-up-down", calendar: "calendar-days", chevronLeft: "chevron-left",
  chevronRight: "chevron-right", subapp: "blocks",
}
const nodes = {}
for (const [name, slug] of Object.entries(names)) {
  const module = await import(`lucide-react/icons/${slug}`)
  nodes[name] = module.__iconData.node.map(([tag, attributes]) => {
    const { key: _key, ...rest } = attributes
    return [tag, rest]
  })
}
const kit = new URL("../src/subapp-ui-kit/", import.meta.url)
const json = JSON.stringify(nodes)
const header = "// Generated from Lucide Icons; see pi-icons-license.txt. Do not edit by hand.\n"
const react = `${header}import { createElement } from "react"\n\nconst icons = ${json} as const\n\nexport type PiIconName = keyof typeof icons\n\nexport function PiIcon({ name, className = "pi-icon" }: { readonly name: PiIconName; readonly className?: string }) {\n  return <svg className={className} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.75} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">{icons[name].map(([tag, attributes], index) => createElement(tag, { ...attributes, key: index }))}</svg>\n}\n`
const browser = `${header}/* global document, window */\n(function () {\n  const icons = ${json}\n  const escape = value => String(value).replace(/[&<>"]/g, char => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[char])\n  const svg = (name, className = "pi-icon") => {\n    if (!Object.prototype.hasOwnProperty.call(icons, name)) throw new Error("未知图标: " + name)\n    const content = icons[name].map(([tag, attributes]) => "<" + tag + Object.entries(attributes).map(([key, value]) => " " + key + '="' + escape(value) + '"').join("") + "></" + tag + ">").join("")\n    return '<svg class="' + escape(className) + '" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">' + content + '</svg>'\n  }\n  const mount = (root = document) => { root.querySelectorAll("[data-pi-icon]").forEach(element => { const name = element.getAttribute("data-pi-icon"); element.innerHTML = svg(name); element.removeAttribute("data-pi-icon") }) }\n  window.PiIcons = { svg, mount }\n})()\n`
const license = await readFile(fileURLToPath(new URL("../node_modules/lucide-react/LICENSE", import.meta.url)), "utf8")
await Promise.all([
  writeFile(new URL("pi-icon.tsx", kit), react),
  writeFile(new URL("pi-icons.js", kit), browser),
  writeFile(new URL("pi-icons-license.txt", kit), license),
])
