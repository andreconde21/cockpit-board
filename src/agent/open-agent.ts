import { Notice, Platform } from "obsidian";
import { nodeApis, startDetached } from "../node";

/**
 * A card's `agent:` frontmatter names the herdr terminal working on it (e.g. "t39" or
 * "development-central/t33"). Opening it hands a herdr:// link to the system, whose
 * handler (herdr-open on the author's machine) shows that terminal in Herdr.
 */
const ADDR = /^[A-Za-z0-9._-]+(\/[A-Za-z0-9._-]+)*$/;

export function agentAddress(value: unknown): string {
  const s = typeof value === "string" ? value.trim().replace(/^herdr:\/\//, "") : "";
  return s.length <= 200 && ADDR.test(s) ? s : "";
}

export function openAgent(addr: string): void {
  const a = agentAddress(addr);
  if (!a) { new Notice("This card's agent address is not valid."); return; }
  const node = Platform.isDesktopApp ? nodeApis() : null;
  const url = `herdr://${a}`;
  if (!node) { window.open(url); return; }
  const opener = Platform.isMacOS ? "open" : Platform.isWin ? "explorer" : "xdg-open";
  startDetached(node, opener, [url]).catch(() => new Notice(`Could not open ${url}: is a herdr:// handler installed?`));
}
