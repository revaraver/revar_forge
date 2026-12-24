import fs from "node:fs";
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";

const VIDEO_EXT_RE = /\.(?:mp4|mov|mkv|webm|avi)$/i;
// Match Windows drive paths (e.g. D:\foo\bar.mp4 or "E:\download\... [Source].mp4")
const WIN_PATH_RE =
  /(?:"([A-Za-z]:[\\/][^"\r\n]+\.(?:mp4|mov|mkv|webm|avi))"|'([A-Za-z]:[\\/][^'\r\n]+\.(?:mp4|mov|mkv|webm|avi))'|([A-Za-z]:[\\/][^\r\n]*?\.(?:mp4|mov|mkv|webm|avi)))/gi;
const OLD_VID_TAG_RE = /<VID\b[^>]*\bpath="([^"]+)"[^>]*\/?>/gi;
const HANDLED_PLACEHOLDER = "[Strata native video handled]";

function normalizePathKey(p: string): string {
  return p.replace(/\//g, "\\").toLowerCase();
}

function resolveExistingVideoPath(raw: string): string | null {
  const cleaned = raw.trim().replace(/^[`"'<]+|[`"'>]+$/g, "");
  if (!cleaned || !VIDEO_EXT_RE.test(cleaned)) return null;
  try {
    if (fs.existsSync(cleaned) && fs.statSync(cleaned).isFile()) return cleaned;
  } catch {}
  // Terminal drag/drop on Windows sometimes swallows the backslash before '(' or '[' (e.g. E:\download(foo).mp4 -> E:\download\(foo).mp4)
  for (const ch of ["(", "[", "【"]) {
    let idx = cleaned.indexOf(ch);
    while (idx > 2) {
      if (cleaned[idx - 1] !== "\\" && cleaned[idx - 1] !== "/") {
        const cand = cleaned.slice(0, idx) + "\\" + cleaned.slice(idx);
        try {
          if (fs.existsSync(cand) && fs.statSync(cand).isFile()) return cand;
        } catch {}
      }
      idx = cleaned.indexOf(ch, idx + 1);
    }
  }
  return null;
}

function extractVideoPaths(text: string): string[] {
  const found: string[] = [];
  const seen = new Set<string>();
  let m: RegExpExecArray | null;
  WIN_PATH_RE.lastIndex = 0;
  while ((m = WIN_PATH_RE.exec(text)) !== null) {
    const raw = (m[1] || m[2] || m[3] || "").trim();
    if (!raw || !VIDEO_EXT_RE.test(raw)) continue;
    const resolved = resolveExistingVideoPath(raw);
    if (!resolved) continue;
    const key = normalizePathKey(resolved);
    if (seen.has(key)) continue;
    seen.add(key);
    found.push(resolved);
  }
  return found;
}

function isStrataModelObj(model: unknown): boolean {
  if (!model) return false;
  if (typeof model === "string") return model.toLowerCase().includes("strata");
  if (typeof model === "object") {
    const m = model as Record<string, unknown>;
    const hay = `${typeof m.id === "string" ? m.id : ""} ${typeof m.name === "string" ? m.name : ""} ${typeof m.requestModelId === "string" ? m.requestModelId : ""}`.toLowerCase();
    return hay.includes("strata");
  }
  return false;
}

function nativeNoticeFor(videoPath: string): string {
  return `[Strata 原生 3D 视频已直接输入模型（2fps/高分辨率），无需再用 ffmpeg 抽帧或看缩略图；文件路径：${videoPath}]`;
}

function isVideoAttachmentCustomMsg(msg: unknown): { index?: number; path: string } | null {
  if (!msg || typeof msg !== "object") return null;
  const m = msg as Record<string, unknown>;
  if (m.role !== "custom" || m.display !== false) return null;
  const ct = typeof m.customType === "string" ? m.customType.toLowerCase() : "";
  const details = m.details && typeof m.details === "object" ? (m.details as Record<string, unknown>) : null;
  if (ct === "video-attachment" || ct.includes("video")) {
    const rawPath =
      (details && typeof details.path === "string" && details.path) ||
      (details && typeof details.sourcePath === "string" && details.sourcePath) ||
      "";
    const resolved = rawPath ? resolveExistingVideoPath(rawPath) : null;
    if (resolved) {
      const idx =
        details && typeof details.index === "number" && Number.isInteger(details.index) && details.index > 0
          ? details.index
          : undefined;
      return { index: idx, path: resolved };
    }
  }
  // Future-proof fallback: hidden custom message whose text carries a video-attachment contact-sheet notice
  const txt = typeof m.content === "string" ? m.content : "";
  if (txt && /(?:\$\$VID\d+\$\$|contact-sheet\s+preview|attached\s+a\s+video)/i.test(txt)) {
    const paths = extractVideoPaths(txt);
    if (paths.length > 0) {
      return { index: 1, path: paths[0] };
    }
  }
  return null;
}

function isWireImagePart(part: unknown): boolean {
  if (!part || typeof part !== "object") return false;
  const t = (part as Record<string, unknown>).type;
  return t === "image_url" || t === "input_image" || t === "image";
}

function isWireVideoAttachmentNoticeText(text: string): boolean {
  return (
    /(?:attached\s+a\s+video\s+as\s+`?\$\$VID\d+\$\$|contact-sheet\s+preview|inspect\s+this\s+video\s+directly\s+via\s+`?video_read`?)/i.test(
      text,
    ) || /<VID\b[^>]*\bpath=/i.test(text)
  );
}

export default function (pi: ExtensionAPI) {
  let nativeVideoEnabled = true;

  const toggleHandler = async (
    args: string | undefined,
    ctx: { ui?: { notify?: (msg: string, level?: string) => void } },
  ) => {
    const arg = (args ?? "").trim().toLowerCase();
    if (arg === "on" || arg === "1" || arg === "true") {
      nativeVideoEnabled = true;
    } else if (arg === "off" || arg === "0" || arg === "false") {
      nativeVideoEnabled = false;
    } else if (arg === "status") {
      // keep current state
    } else {
      nativeVideoEnabled = !nativeVideoEnabled;
    }
    const label = nativeVideoEnabled
      ? "ON（Strata 原生 3D 视频模式：自动注入 video_url、精准剥离视频 6 帧拼图并全局去重，最高 32K tokens / 64 帧）"
      : "OFF（OMP 默认 6 帧缩略图模式：极速省上下文，约 ~1.5K tokens）";
    ctx?.ui?.notify?.(`Strata 原生视频读取: ${label}`, "info");
  };

  pi.registerCommand("native-video", {
    description: "切换 Strata 原生 3D 视频读取模式（/native-video [on|off|status]）",
    handler: toggleHandler,
  });

  pi.registerCommand("nv", {
    description: "切换 Strata 原生 3D 视频读取模式（/native-video 简写）",
    handler: toggleHandler,
  });

  // Layer 1 (Upgrade-Proof Structured Hook):
  // Intercepts OMP's structured AgentMessage[] BEFORE convertToLlm/richText rendering:
  // - Recognizes OMP 19.6+ adjacent `customType: "video-attachment"` + `user` message pairs by structured metadata
  //   (`details.index`, `details.path`, `richText` video chips) — completely immune to prompt wording changes.
  // - Marks redundant `video-attachment` notices `excludeFromContext: true` (preserving array indices for prompt cache).
  // - Strips ONLY the video contact-sheet image(s) at their exact 1-based `details.index` so normal user photos survive.
  pi.on("context", (event, ctx) => {
    if (!nativeVideoEnabled) return;
    if (!isStrataModelObj((ctx as { model?: unknown } | undefined)?.model)) return;

    const rawMsgs = (event as { messages?: unknown[] } | null | undefined)?.messages;
    if (!Array.isArray(rawMsgs) || rawMsgs.length === 0) return;

    const msgs = rawMsgs.slice();
    let changed = false;

    for (let n = 0; n < msgs.length; n++) {
      const msg = msgs[n];
      if (!msg || typeof msg !== "object") continue;
      const u = msg as Record<string, unknown>;
      if (u.role !== "user") continue;

      // Scan immediately preceding hidden custom messages (same traversal as OMP's own de(e, n))
      const attMsgIndices: number[] = [];
      const dropImageOrdinals = new Set<number>();
      const attachedPaths: string[] = [];
      const seenPathKeys = new Set<string>();

      for (let i = n - 1; i >= 0; i--) {
        const prev = msgs[i];
        if (!prev || typeof prev !== "object") break;
        const p = prev as Record<string, unknown>;
        if (p.role !== "custom" || p.display !== false) break;
        const info = isVideoAttachmentCustomMsg(p);
        if (!info) continue;
        attMsgIndices.push(i);
        if (info.index !== undefined) dropImageOrdinals.add(info.index);
        const key = normalizePathKey(info.path);
        if (!seenPathKeys.has(key)) {
          seenPathKeys.add(key);
          attachedPaths.unshift(info.path);
        }
      }

      // Also inspect richText video chips as secondary structured source
      const richText = Array.isArray(u.richText) ? u.richText : null;
      let hasRichVideoChip = false;
      if (richText) {
        for (const chip of richText) {
          if (!chip || typeof chip !== "object") continue;
          const c = chip as Record<string, unknown>;
          if (c.type !== "video") continue;
          hasRichVideoChip = true;
          const rawLink =
            (typeof c.link === "string" && c.link) || (typeof c.path === "string" && c.path) || "";
          const resolved = rawLink ? resolveExistingVideoPath(rawLink) : null;
          if (resolved) {
            const key = normalizePathKey(resolved);
            if (!seenPathKeys.has(key)) {
              seenPathKeys.add(key);
              attachedPaths.push(resolved);
            }
          }
          if (dropImageOrdinals.size === 0 && typeof c.n === "number" && Number.isInteger(c.n) && c.n > 0) {
            dropImageOrdinals.add(c.n);
          }
        }
      }

      if (attMsgIndices.length === 0 && !hasRichVideoChip) continue;
      if (attachedPaths.length === 0) continue;

      changed = true;

      // 1) Silence redundant `video-attachment` custom messages while keeping array indices intact
      for (const idx of attMsgIndices) {
        const prev = msgs[idx] as Record<string, unknown>;
        msgs[idx] = {
          ...prev,
          content: HANDLED_PLACEHOLDER,
          excludeFromContext: true,
        };
      }

      // 2) Strip ONLY the contact-sheet preview image(s) corresponding to attached video(s)
      let nextContent = u.content;
      if (Array.isArray(u.content)) {
        let imgOrd = 0;
        const filtered: unknown[] = [];
        for (const part of u.content) {
          if (part && typeof part === "object" && (part as Record<string, unknown>).type === "image") {
            imgOrd++;
            if (dropImageOrdinals.has(imgOrd)) continue;
          }
          filtered.push(part);
        }
        if (!richText) {
          const noticeBlock = attachedPaths.map(nativeNoticeFor).join("\n");
          nextContent = [{ type: "text", text: noticeBlock }, ...filtered];
        } else {
          nextContent = filtered;
        }
      } else if (typeof u.content === "string" && !richText) {
        nextContent = `${attachedPaths.map(nativeNoticeFor).join("\n")}\n${u.content}`;
      }

      // 3) Rewrite richText video chips so OMP's convertToLlm emits clean Strata notice + single path
      let nextRichText = richText;
      if (richText) {
        let replacedAnyChip = false;
        const mapped = richText.map(chip => {
          if (!chip || typeof chip !== "object") return chip;
          const c = chip as Record<string, unknown>;
          if (c.type !== "video") return chip;
          const rawLink =
            (typeof c.link === "string" && c.link) || (typeof c.path === "string" && c.path) || "";
          const resolved = (rawLink ? resolveExistingVideoPath(rawLink) : null) || attachedPaths[0];
          replacedAnyChip = true;
          return ` ${nativeNoticeFor(resolved)} `;
        });
        if (!replacedAnyChip) {
          mapped.unshift(`${attachedPaths.map(nativeNoticeFor).join("\n")}\n`);
        }
        nextRichText = mapped;
      }

      msgs[n] = {
        ...u,
        content: nextContent,
        ...(nextRichText ? { richText: nextRichText } : {}),
      };
    }

    if (!changed) return;
    return { messages: msgs };
  });

  // Layer 2 (Wire-Level Universal Guard & Cross-Message Deduplication):
  // - Injects Strata native `{ type: "video_url", video_url: { url } }` for every unique video path.
  // - Globally deduplicates video_url across the entire conversation so the same video is NEVER
  //   encoded twice (preventing duplicate ~32K-token burns even if OMP splits or echoes video paths).
  // - Acts as a transport-level fallback stripper if any future OMP version bypasses Layer 1.
  pi.on("before_provider_request", event => {
    if (!nativeVideoEnabled) return;
    const payload = event.payload as Record<string, unknown> | null | undefined;
    if (!payload || typeof payload !== "object") return;

    const model = typeof payload.model === "string" ? payload.model.toLowerCase() : "";
    if (!model.includes("strata")) return;

    const messages = payload.messages;
    if (!Array.isArray(messages) || messages.length === 0) return;

    let changed = false;
    const conversationSeenVideos = new Set<string>();
    // Pre-register any video_url already present in the payload
    for (const msg of messages) {
      if (!msg || typeof msg !== "object") continue;
      const c = (msg as Record<string, unknown>).content;
      if (!Array.isArray(c)) continue;
      for (const part of c) {
        if (part && typeof part === "object") {
          const p = part as Record<string, unknown>;
          if (p.type === "video_url" && p.video_url && typeof p.video_url === "object") {
            const u = (p.video_url as Record<string, unknown>).url;
            if (typeof u === "string") conversationSeenVideos.add(normalizePathKey(u));
          }
        }
      }
    }

    let pendingFallbackContactSheetsToDrop = 0;
    const nextMessages: unknown[] = [];

    for (const msg of messages) {
      if (!msg || typeof msg !== "object") {
        nextMessages.push(msg);
        continue;
      }
      const m = msg as Record<string, unknown>;
      const role = typeof m.role === "string" ? m.role : "";

      if (role === "assistant") {
        pendingFallbackContactSheetsToDrop = 0;
        nextMessages.push(msg);
        continue;
      }

      // Drop Layer 1 placeholder if a future OMP ever ignored `excludeFromContext: true`
      if (typeof m.content === "string" && m.content.trim() === HANDLED_PLACEHOLDER) {
        changed = true;
        continue;
      }

      if (role !== "user" && role !== "developer") {
        nextMessages.push(msg);
        continue;
      }

      let textToScan = "";
      if (typeof m.content === "string") {
        textToScan = m.content;
      } else if (Array.isArray(m.content)) {
        for (const part of m.content) {
          if (part && typeof part === "object") {
            const p = part as Record<string, unknown>;
            if ((p.type === "text" || p.type === "input_text") && typeof p.text === "string") {
              textToScan += "\n" + p.text;
            }
          }
        }
      } else {
        nextMessages.push(msg);
        continue;
      }

      const trimmedText = textToScan.trim();
      if (trimmedText === HANDLED_PLACEHOLDER) {
        changed = true;
        continue;
      }

      const extracted = extractVideoPaths(textToScan);
      const newVideos: string[] = [];
      for (const p of extracted) {
        const key = normalizePathKey(p);
        if (conversationSeenVideos.has(key)) continue;
        conversationSeenVideos.add(key);
        newVideos.push(p);
      }

      const looksLikeWireNotice = isWireVideoAttachmentNoticeText(textToScan);
      const hasOldVidTag = /<VID\b[^>]*\bpath=/i.test(textToScan);
      const hasImages = Array.isArray(m.content) && m.content.some(isWireImagePart);

      // Fallback for unstripped standalone `video-attachment` notice (text-only message preceding user message)
      if (looksLikeWireNotice && !hasImages && extracted.length > 0 && !hasOldVidTag) {
        pendingFallbackContactSheetsToDrop += extracted.length;
        changed = true;
        const noticeText = extracted.map(nativeNoticeFor).join("\n");
        const videoParts = newVideos.map(p => ({ type: "video_url", video_url: { url: p } }));
        if (videoParts.length > 0) {
          nextMessages.push({
            ...m,
            role: "user",
            content: [...videoParts, { type: "text", text: noticeText }],
          });
        } else {
          nextMessages.push({
            ...m,
            content: typeof m.content === "string" ? noticeText : [{ type: "text", text: noticeText }],
          });
        }
        continue;
      }

      // Only inject video_url on user messages (never on developer/system).
      // Guard against accidentally injecting 3+ videos when user pastes long terminal logs containing .mp4 paths
      // (explicit Layer-1 video attachments carry the Strata native notice and are never capped).
      const hasExplicitNativeNotice = textToScan.includes("[Strata 原生 3D 视频已直接输入模型");
      const safeNewVideos =
        !hasExplicitNativeNotice && newVideos.length > 2 && textToScan.length > 600
          ? []
          : newVideos;
      const videoParts =
        role === "user" ? safeNewVideos.map(p => ({ type: "video_url", video_url: { url: p } })) : [];

      let dropCountThisMsg = 0;
      if (role === "user" && hasImages) {
        if (hasOldVidTag) {
          dropCountThisMsg = Math.max(1, extracted.length);
        } else if (pendingFallbackContactSheetsToDrop > 0) {
          dropCountThisMsg = pendingFallbackContactSheetsToDrop;
          pendingFallbackContactSheetsToDrop = 0;
        }
      }

      if (videoParts.length === 0 && dropCountThisMsg === 0 && !hasOldVidTag) {
        nextMessages.push(msg);
        continue;
      }

      changed = true;

      if (typeof m.content === "string") {
        const cleanedText = hasOldVidTag
          ? m.content.replace(OLD_VID_TAG_RE, (_all, p1: string) => nativeNoticeFor(resolveExistingVideoPath(p1) || p1))
          : m.content;
        nextMessages.push({
          ...m,
          content: [...videoParts, { type: "text", text: cleanedText }],
        });
        continue;
      }

      let dropped = 0;
      const filteredParts = (m.content as unknown[])
        .filter(part => {
          if (dropped < dropCountThisMsg && isWireImagePart(part)) {
            dropped++;
            return false;
          }
          return true;
        })
        .map(part => {
          if (!hasOldVidTag || !part || typeof part !== "object") return part;
          const p = part as Record<string, unknown>;
          if ((p.type === "text" || p.type === "input_text") && typeof p.text === "string" && /<VID\b[^>]*\bpath=/i.test(p.text)) {
            return {
              ...p,
              text: p.text.replace(OLD_VID_TAG_RE, (_all, p1: string) => nativeNoticeFor(resolveExistingVideoPath(p1) || p1)),
            };
          }
          return part;
        });

      nextMessages.push({
        ...m,
        content: [...videoParts, ...filteredParts],
      });
    }

    if (!changed) return;
    return { ...payload, messages: nextMessages };
  });
}
