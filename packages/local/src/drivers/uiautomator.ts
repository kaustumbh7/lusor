import type { Bounds, StructuredNode } from "@lusor/format";

export interface ScreenSize {
  width: number;
  height: number;
}

const TAG = /<(\/?)(hierarchy|node)((?:\s+[\w:.-]+\s*=\s*"[^"]*")*)\s*(\/?)>/g;
const ATTR = /([\w:.-]+)\s*=\s*"([^"]*)"/g;
const BOUNDS = /^\[(-?\d+),(-?\d+)\]\[(-?\d+),(-?\d+)\]$/;
const ENTITY = /&(?:#(\d+)|#x([0-9a-fA-F]+)|(amp|lt|gt|quot|apos));/g;
const NAMED: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };

function decode(value: string): string {
  return value.replace(ENTITY, (entity: string, dec?: string, hex?: string, name?: string) => {
    if (name) return NAMED[name];
    if (hex) return String.fromCodePoint(parseInt(hex, 16));
    return dec ? String.fromCodePoint(Number(dec)) : entity;
  });
}

function attributes(raw: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const [, key, value] of raw.matchAll(ATTR)) out.set(key, decode(value));
  return out;
}

function parseBounds(raw: string | undefined): Bounds | null {
  const m = raw ? BOUNDS.exec(raw) : null;
  return m ? { left: Number(m[1]), top: Number(m[2]), right: Number(m[3]), bottom: Number(m[4]) } : null;
}

function visibilityPct(b: Bounds, screen: ScreenSize): number {
  const area = (b.right - b.left) * (b.bottom - b.top);
  const w = Math.min(b.right, screen.width) - Math.max(b.left, 0);
  const h = Math.min(b.bottom, screen.height) - Math.max(b.top, 0);
  if (area <= 0 || w <= 0 || h <= 0) return 0;
  return Math.max(0, Math.min(100, Math.floor((w * h * 100) / area)));
}

const orNull = (value: string | undefined): string | null => (value ? value : null);

export function uiautomatorRotation(xml: string): number {
  return Number(/<hierarchy\b[^>]*\brotation="(\d)"/.exec(xml)?.[1] ?? 0);
}

export function uiautomatorPackage(xml: string, screen: ScreenSize): string {
  const counts = new Map<string, number>();
  let systemUiCount = 0;
  for (const m of xml.matchAll(TAG)) {
    const [, closing, tag, raw] = m;
    if (tag !== "node" || closing) continue;
    const a = attributes(raw ?? "");
    const bounds = parseBounds(a.get("bounds"));
    if (!bounds || visibilityPct(bounds, screen) <= 0) continue;
    const pkg = (a.get("package") ?? "").trim();
    if (!pkg || pkg === "android") continue;
    if (pkg === "com.android.systemui") {
      systemUiCount += 1;
      continue;
    }
    counts.set(pkg, (counts.get(pkg) ?? 0) + 1);
  }
  let best = "";
  let bestCount = 0;
  for (const [pkg, count] of counts) {
    if (count > bestCount) {
      best = pkg;
      bestCount = count;
    }
  }
  return best || (systemUiCount > 0 ? "com.android.systemui" : "");
}

export function parseUiautomatorXml(xml: string, screen: ScreenSize): StructuredNode[] {
  const nodes: StructuredNode[] = [];
  const kept: boolean[] = [];
  let depth = -1;
  for (const m of xml.matchAll(TAG)) {
    const [, closing, tag, raw, selfClosing] = m;
    if (tag !== "node") continue;
    if (closing) {
      depth -= 1;
      continue;
    }
    depth += 1;
    const a = attributes(raw ?? "");
    const bounds = parseBounds(a.get("bounds"));
    const visible = bounds ? visibilityPct(bounds, screen) : 0;
    const drawingOrder = Number(a.get("drawing-order"));
    kept[depth] = bounds !== null && visible > 0;
    if (bounds && visible > 0) {
      const flag = (name: string) => a.get(name) === "true";
      const password = flag("password");
      nodes.push({
        stable_id: `node_${String(nodes.length + 1).padStart(3, "0")}`,
        class_name: a.get("class") || "unknown",
        resource_id: orNull(a.get("resource-id")),
        text: password ? null : orNull(a.get("text")),
        content_desc: password ? null : orNull(a.get("content-desc")),
        bounds,
        depth: Math.max(depth, 0),
        visibility_pct: visible,
        flags: {
          clickable: flag("clickable"),
          focusable: flag("focusable"),
          checkable: flag("checkable"),
          scrollable: flag("scrollable"),
          long_clickable: flag("long-clickable"),
          focused: flag("focused"),
          enabled: flag("enabled"),
          checked: flag("checked"),
          selected: flag("selected"),
          ...(password ? { password: true } : {}),
        },
        // Paint order only compares siblings, so a node whose parent was dropped has none to report.
        ...(depth > 0 && kept[depth - 1] && drawingOrder > 0 ? { drawing_order: drawingOrder } : {}),
      });
    }
    if (selfClosing) depth -= 1;
  }
  return nodes;
}
