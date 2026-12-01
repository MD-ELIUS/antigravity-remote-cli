import fs from 'node:fs/promises';
import { chromium } from 'playwright-core';

const DEFAULT_TIMEOUT_MS = 5000;

const PROMPT_SELECTOR = [
  'textarea:not([readonly]):not([disabled]):not([aria-hidden="true"]):not(.ime-text-area):not(.inputarea)',
  '[contenteditable="true"]:not([aria-hidden="true"])',
].join(', ');
const PROMPT_HINT_REGEX = /\b(ask|prompt|message|chat|type)\b/i;

// Lightweight concurrency guard so overlapping polling requests never pile up on CDP.
let cdpQueue = Promise.resolve();
let chatPollInFlight = false;

function withCdpLock(fn, timeoutMs = DEFAULT_TIMEOUT_MS + 2000) {
  const run = async () => {
    let timer;
    try {
      return await Promise.race([
        fn(),
        new Promise((_, reject) => {
          timer = setTimeout(() => {
            reject(new Error(`CDP operation timed out after ${timeoutMs}ms`));
          }, timeoutMs);
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  };

  const next = cdpQueue.then(run, run);
  cdpQueue = next.catch(() => {});
  return next;
}

/**
 * Connect to Antigravity IDE over CDP, run `fn(browser)`, and always close the
 * CDP client handle in `finally` so no stale connections persist across requests.
 */
async function withBrowser(cdpUrl, fn) {
  return withCdpLock(async () => {
    let browser = null;
    try {
      browser = await chromium.connectOverCDP(cdpUrl, { timeout: DEFAULT_TIMEOUT_MS });
      browser.on('disconnected', () => {});
      return await fn(browser);
    } finally {
      if (browser) {
        await browser.close().catch(() => {});
      }
    }
  });
}

/**
 * Filter real IDE workbench windows, excluding devtools, about:blank, closed pages,
 * and onboarding/popup windows.
 */
export async function getIdePages(browser) {
  const allPages = browser.contexts().flatMap((ctx) => ctx.pages());
  const nonSystem = allPages.filter((p) => {
    if (p.isClosed()) return false;
    const url = p.url() || '';
    if (
      !url ||
      url === 'about:blank' ||
      url.startsWith('devtools://') ||
      url.startsWith('chrome://') ||
      url.startsWith('chrome-extension://')
    ) {
      return false;
    }
    return true;
  });

  const workbenchPages = [];
  for (const page of nonSystem) {
    try {
      const url = page.url() || '';
      if (/onboarding|auth|login|popup/i.test(url)) continue;
      const dims = await Promise.race([
        page.evaluate(() => ({ w: window.innerWidth, h: window.innerHeight })),
        new Promise((_, reject) => setTimeout(() => reject(new Error('timeout')), 1500)),
      ]);
      if (dims && dims.w >= 300 && dims.h >= 200) {
        workbenchPages.push(page);
      }
    } catch {
      // Skip unresponsive or closing pages.
    }
  }

  return workbenchPages.length > 0 ? workbenchPages : nonSystem;
}

async function selectIdePage(browser, windowSelector = null) {
  const pages = await getIdePages(browser);
  if (pages.length === 0) {
    throw new Error('No active Antigravity IDE windows found over CDP.');
  }

  let activePage = pages[0];

  if (windowSelector !== null && windowSelector !== undefined && windowSelector !== '') {
    const idx = Number(windowSelector);
    if (Number.isInteger(idx) && idx >= 0 && idx < pages.length) {
      activePage = pages[idx];
    } else if (typeof windowSelector === 'string') {
      const needle = windowSelector.toLowerCase();
      for (const p of pages) {
        const title = (await p.title().catch(() => '')).toLowerCase();
        if (title.includes(needle)) {
          activePage = p;
          break;
        }
      }
    }
  } else {
    // Prefer focused window, otherwise most recently opened window with a prompt input
    let focusedPage = null;
    for (let i = pages.length - 1; i >= 0; i--) {
      const hasFocus = await pages[i].evaluate(() => document.hasFocus()).catch(() => false);
      if (hasFocus) {
        focusedPage = pages[i];
        break;
      }
    }
    if (focusedPage) {
      activePage = focusedPage;
    } else {
      let recentPromptPage = null;
      for (let i = pages.length - 1; i >= 0; i--) {
        for (const frame of pages[i].frames()) {
          try {
            if ((await frame.locator(PROMPT_SELECTOR).count()) > 0) {
              recentPromptPage = pages[i];
              break;
            }
          } catch {
            // Ignore inaccessible frames
          }
        }
        if (recentPromptPage) break;
      }
      activePage = recentPromptPage || pages[pages.length - 1];
    }
  }

  activePage.setDefaultTimeout(DEFAULT_TIMEOUT_MS);
  await activePage.bringToFront().catch(() => {});
  return activePage;
}

export async function listWindows(cdpUrl) {
  return withBrowser(cdpUrl, async (browser) => {
    const pages = await getIdePages(browser);
    const windows = [];
    for (let i = 0; i < pages.length; i++) {
      const page = pages[i];
      const title = await page.title().catch(() => '');
      windows.push({
        index: i,
        title: title || page.url() || `Window ${i + 1}`,
        url: page.url(),
      });
    }
    return windows;
  });
}

async function findPromptInput(page) {
  const frames = page.frames();
  let preferredInput = null;
  let lastValidInput = null;

  for (const frame of frames) {
    let elements = [];
    try {
      elements = await frame.locator(PROMPT_SELECTOR).all();
    } catch {
      continue;
    }

    for (const el of elements) {
      try {
        if (!(await el.isVisible()) || !(await el.isEditable())) {
          continue;
        }
        const box = await el.boundingBox();
        if (!box || box.width <= 50 || box.height <= 15) {
          continue;
        }

        lastValidInput = el;
        const hintText = await el.evaluate((node) =>
          [
            node.getAttribute('placeholder') || '',
            node.getAttribute('aria-label') || '',
            node.getAttribute('data-placeholder') || '',
          ].join(' ')
        );

        if (PROMPT_HINT_REGEX.test(hintText)) {
          preferredInput = el;
        }
      } catch {
        // Skip detached elements
      }
    }
  }

  return preferredInput || lastValidInput;
}

export async function sendPrompt(cdpUrl, promptText, windowIndex = null) {
  if (!promptText || typeof promptText !== 'string' || !promptText.trim()) {
    throw new Error('Prompt text is required.');
  }

  return withBrowser(cdpUrl, async (browser) => {
    const page = await selectIdePage(browser, windowIndex);
    let input = await findPromptInput(page);

    if (!input) {
      const modKey = process.platform === 'darwin' ? 'Meta' : 'Control';
      await page.keyboard.press(`${modKey}+l`);
      await page.waitForTimeout(600);
      input = await findPromptInput(page);
    }

    if (!input) {
      throw new Error('Could not find an active Antigravity chat input box.');
    }

    await input.click({ timeout: DEFAULT_TIMEOUT_MS });
    try {
      await input.fill(promptText, { timeout: DEFAULT_TIMEOUT_MS });
    } catch {
      await page.keyboard.insertText(promptText);
    }

    await page.keyboard.press('Enter');
    return { ok: true, sent: true };
  });
}

export function parseConversationText(rawText) {
  let text = (rawText || '').replace(/\r\n/g, '\n').trim();
  if (!text) return [];

  const convIdx = text.indexOf('Conversation Log');
  if (convIdx !== -1) {
    text = text.slice(convIdx + 'Conversation Log'.length);
  }

  let askIdx = text.lastIndexOf('Ask anything, @ to mention');
  if (askIdx === -1) {
    askIdx = text.lastIndexOf('Ask anything');
  }
  if (askIdx !== -1) {
    text = text.slice(0, askIdx);
  }

  text = text.trim();
  if (!text) return [];

  const markerRegex = /(?:^|\n)\s*(You said|Agent said|Agent working)\b[:\s]*/gi;
  const matches = Array.from(text.matchAll(markerRegex));

  if (matches.length > 0) {
    const parsed = [];
    for (let i = 0; i < matches.length; i++) {
      const m = matches[i];
      const role = m[1].toLowerCase().startsWith('you') ? 'user' : 'agent';
      const start = m.index + m[0].length;
      const end = i + 1 < matches.length ? matches[i + 1].index : text.length;
      const rawBody = text.slice(start, end).trim();
      const body = m[1].toLowerCase() === 'agent working' ? `Agent working\n${rawBody}`.trim() : rawBody;
      if (body) {
        parsed.push({ role, text: body, html: '' });
      }
    }
    return parsed.slice(-15);
  }

  return [];
}

export function parseConversationHtml(rawHtml) {
  let html = (rawHtml || '').trim();
  if (!html) return [];

  const convIdx = html.indexOf('Conversation Log');
  if (convIdx !== -1) {
    html = html.slice(convIdx + 'Conversation Log'.length);
  }

  let askIdx = html.lastIndexOf('Ask anything, @ to mention');
  if (askIdx === -1) {
    askIdx = html.lastIndexOf('Ask anything');
  }
  if (askIdx !== -1) {
    html = html.slice(0, askIdx);
  }

  html = html.trim();
  if (!html) return [];

  const markerRegex = /(?:^|\n|>|\s)(You said|Agent said|Agent working)\b/gi;
  const matches = Array.from(html.matchAll(markerRegex));
  if (matches.length === 0) return [];

  const parsed = [];
  for (let i = 0; i < matches.length; i++) {
    const m = matches[i];
    const markerWord = m[1];
    const role = markerWord.toLowerCase().startsWith('you') ? 'user' : 'agent';
    const markerPos = m.index + m[0].indexOf(markerWord) + markerWord.length;
    const end = i + 1 < matches.length ? matches[i + 1].index : html.length;
    let bodyHtml = html.slice(markerPos, end).trim();
    bodyHtml = bodyHtml.replace(/^(?:<\/[^>]+>|<br\s*\/?>|\s|:)+/i, '').trim();
    if (markerWord.toLowerCase() === 'agent working') {
      bodyHtml = `<p><strong>Agent working</strong></p>${bodyHtml}`;
    }
    const plainText = bodyHtml.replace(/<[^>]+>/g, '').trim();
    if (plainText) {
      parsed.push({ role, text: plainText, html: bodyHtml });
    }
  }

  return parsed.slice(-15);
}

function escapeHtmlServer(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function formatAgentWorkingMessage(rawText) {
  const normalized = String(rawText || '').replace(/\r\n/g, '\n').trim();
  if (!/\bAgent working\b/i.test(normalized)) return null;

  // Separate concatenated step statuses (e.g. "...index.htmlDoneApply..." -> "...index.html\nDone\nApply...")
  let body = normalized.replace(/^Agent working\s*/i, '').trim();
  body = body.replace(/(Done|In progress|Not started|Pending|Failed|Skipped)(?=[A-Z0-9])/g, '$1\n');
  body = body.replace(/([^\n\s])(Done|In progress|Not started|Pending|Failed|Skipped)\b/g, '$1 — $2');

  const lines = body
    .split(/\n+/)
    .map((l) => l.trim())
    .filter(Boolean);

  const steps = [];
  let pendingTitle = '';
  const statusOnlyRe = /^(Done|In progress|Not started|Pending|Failed|Skipped)$/i;
  const trailingStatusRe = /^(.*?)\s*(?:—|-)?\s*(Done|In progress|Not started|Pending|Failed|Skipped)$/i;

  for (const line of lines) {
    if (statusOnlyRe.test(line)) {
      if (pendingTitle) {
        steps.push({ title: pendingTitle.replace(/^\d+\.\s*/, ''), status: line });
        pendingTitle = '';
      }
      continue;
    }
    const m = line.match(trailingStatusRe);
    if (m && m[1].trim()) {
      if (pendingTitle) {
        steps.push({ title: pendingTitle.replace(/^\d+\.\s*/, ''), status: '' });
        pendingTitle = '';
      }
      steps.push({ title: m[1].trim().replace(/^\d+\.\s*/, ''), status: m[2].trim() });
    } else {
      if (pendingTitle) {
        steps.push({ title: pendingTitle.replace(/^\d+\.\s*/, ''), status: '' });
      }
      pendingTitle = line;
    }
  }
  if (pendingTitle) {
    steps.push({ title: pendingTitle.replace(/^\d+\.\s*/, ''), status: '' });
  }

  if (!steps.length) return null;

  const iconFor = (st) => {
    const s = st.toLowerCase();
    if (s === 'done') return '✓';
    if (s === 'in progress') return '⋯';
    if (s === 'failed') return '✕';
    return '○';
  };
  const clsFor = (st) => {
    const s = st.toLowerCase();
    if (s === 'done') return 'done';
    if (s === 'in progress') return 'progress';
    if (s === 'failed') return 'failed';
    return 'pending';
  };

  const cleanText = [
    'Agent working',
    ...steps.map((s) => `${iconFor(s.status)} ${s.title}${s.status ? ` (${s.status})` : ''}`),
  ].join('\n');

  const stepsHtml = steps
    .map(
      (s) =>
        `<div class="ag-step-row ${clsFor(s.status)}"><span class="ag-step-icon">${iconFor(s.status)}</span><span class="ag-step-title">${escapeHtmlServer(s.title)}</span>${s.status ? `<span class="ag-step-badge">${escapeHtmlServer(s.status)}</span>` : ''}</div>`
    )
    .join('');

  const html = `<div class="ag-working-card"><div class="ag-working-head">Agent working</div><div class="ag-working-list">${stepsHtml}</div></div>`;
  return { text: cleanText, html };
}

export function normalizeChatMessages(rawMessages) {
  const out = [];
  for (const msg of rawMessages || []) {
    if (!msg || !msg.text) continue;
    if (msg.role === 'user') {
      const idx = msg.text.search(/\bAgent working\b/i);
      if (idx !== -1) {
        const userPart = msg.text.slice(0, idx).trim();
        const agentPart = msg.text.slice(idx).trim();
        if (userPart) {
          out.push({ role: 'user', text: userPart, html: '' });
        }
        if (agentPart) {
          const formatted = formatAgentWorkingMessage(agentPart);
          out.push({
            role: 'agent',
            text: formatted ? formatted.text : agentPart,
            html: formatted ? formatted.html : '',
          });
        }
        continue;
      }
    }
    if (msg.role !== 'user' && /\bAgent working\b/i.test(msg.text)) {
      const formatted = formatAgentWorkingMessage(msg.text);
      if (formatted) {
        out.push({ role: 'agent', text: formatted.text, html: formatted.html });
        continue;
      }
    }
    out.push(msg);
  }
  return out.slice(-15);
}

/**
 * Extract readable chat/assistant messages with sanitized HTML from the active conversation.
 */
export async function getChatMessages(cdpUrl, windowIndex = null) {
  if (chatPollInFlight) {
    return { ok: true, skipped: true, messages: [] };
  }
  chatPollInFlight = true;

  try {
    const { messages, pendingActions } = await withBrowser(cdpUrl, async (browser) => {
      const page = await selectIdePage(browser, windowIndex);
      let bestText = '';
      let bestHtml = '';
      let bestDomItems = [];
      const pendingActions = { accept: false, reject: false, run: false, stop: false };

      for (const frame of page.frames()) {
        try {
          const result = await frame.evaluate(() => {
            const ALLOWED_TAGS = new Set([
              'p', 'br', 'h1', 'h2', 'h3', 'h4',
              'ul', 'ol', 'li', 'strong', 'b', 'em', 'i',
              'code', 'pre', 'blockquote', 'hr',
              'table', 'thead', 'tbody', 'tr', 'th', 'td',
            ]);
            const BLOCK_UNWRAP_TAGS = new Set([
              'div', 'section', 'article', 'header', 'footer', 'aside', 'main',
            ]);
            const BLOCKED_TAGS = new Set([
              'script', 'style', 'svg', 'button', 'noscript',
              'iframe', 'textarea', 'input', 'select',
            ]);

            function escapeHtml(str) {
              return str
                .replace(/&/g, '&amp;')
                .replace(/</g, '&lt;')
                .replace(/>/g, '&gt;');
            }

            function sanitizeNode(node) {
              if (!node) return '';
              if (node.nodeType === Node.TEXT_NODE) {
                return escapeHtml(node.textContent || '');
              }
              if (node.nodeType !== Node.ELEMENT_NODE) {
                return '';
              }

              const tag = node.tagName.toLowerCase();
              if (BLOCKED_TAGS.has(tag)) {
                return '';
              }

              const inner = Array.from(node.childNodes).map(sanitizeNode).join('');

              if (ALLOWED_TAGS.has(tag)) {
                if (tag === 'br' || tag === 'hr') {
                  return `<${tag}>`;
                }
                if (!inner.trim() && tag !== 'td' && tag !== 'th') {
                  return '';
                }
                return `<${tag}>${inner}</${tag}>`;
              }

              if (BLOCK_UNWRAP_TAGS.has(tag)) {
                return inner.trim() ? `\n${inner}\n` : '';
              }

              return inner;
            }

            const excludedSelector =
              '.settings-editor, [aria-label*="Settings" i], .part.sidebar, .part.activitybar, .part.titlebar, .part.statusbar, .explorer-folders-view, .terminal-outer-container, .monaco-editor';

            function extractDomMessages(rootEl) {
              const candidates = Array.from(
                rootEl.querySelectorAll(
                  '[data-message-id], [role="listitem"], [class*="chat-message" i], [class*="message-content" i], .rendered-markdown, [class*="markdown-body" i], [class*="turn" i]'
                )
              ).filter((node) => !node.closest(excludedSelector));

              const leafNodes = candidates.filter(
                (node) => !candidates.some((other) => other !== node && node.contains(other))
              );

              const items = [];
              for (const node of leafNodes) {
                const rect = node.getBoundingClientRect();
                if (rect.width === 0 || rect.height === 0) continue;

                const rawText = (node.innerText || '').trim();
                if (
                  rawText.length < 2 ||
                  rawText === 'Conversation Log' ||
                  rawText.startsWith('Ask anything, @ to mention')
                ) {
                  continue;
                }

                const cleanText = rawText
                  .replace(/^(You said|Agent said)\s*\n?/i, '')
                  .trim();
                if (!cleanText) continue;

                const html = sanitizeNode(node).trim();
                const isUser =
                  /\b(user|human)\b/i.test(node.className || '') ||
                  /^You said\b/i.test(rawText);

                items.push({
                  role: isUser ? 'user' : 'agent',
                  text: cleanText,
                  html,
                });
              }
              return items;
            }

            function isAgentChatContainer(el, text) {
              if (!text) return false;
              if (el.closest('.settings-editor, .explorer-folders-view, .monaco-editor')) {
                return false;
              }
              if (text.includes('Conversation Log')) return true;
              if (/\bYou said\b/i.test(text) && /\bAgent said\b/i.test(text)) return true;
              const hasAskInput = Boolean(
                el.querySelector(
                  '[placeholder*="Ask anything" i], [data-placeholder*="Ask anything" i], [aria-label*="Ask anything" i]'
                )
              );
              return hasAskInput && /\b(You said|Agent said)\b/i.test(text);
            }

            const logCandidates = Array.from(
              document.querySelectorAll(
                '[role="log"], [aria-label*="Conversation" i], [aria-label*="Chat" i], [class*="conversation" i], [class*="chat-panel" i], [class*="interactive-session" i]'
              )
            ).filter((el) => {
              if (el.closest(excludedSelector)) return false;
              const rect = el.getBoundingClientRect();
              return rect.width > 120 && rect.height > 120;
            });

            let bestContainer = null;
            let conversationText = '';
            for (const el of logCandidates) {
              const t = (el.innerText || '').trim();
              if (isAgentChatContainer(el, t)) {
                if (!conversationText || t.length < conversationText.length) {
                  conversationText = t;
                  bestContainer = el;
                }
              }
            }

            if (bestContainer) {
              return {
                conversationText,
                conversationHtml: sanitizeNode(bestContainer),
                items: extractDomMessages(bestContainer),
              };
            }

            const bodyText = (document.body?.innerText || '').trim();
            const isChatFrame =
              bodyText.includes('Conversation Log') ||
              (/\bYou said\b/i.test(bodyText) && /\bAgent said\b/i.test(bodyText)) ||
              Boolean(
                document.querySelector(
                  '[placeholder*="Ask anything" i], [data-placeholder*="Ask anything" i], [aria-label*="Ask anything" i]'
                )
              );

            if (isChatFrame && !document.querySelector('.settings-editor')) {
              return {
                conversationText: bodyText,
                conversationHtml: document.body ? sanitizeNode(document.body) : '',
                items: document.body ? extractDomMessages(document.body) : [],
              };
            }

            return {
              conversationText: '',
              conversationHtml: '',
              items: [],
            };
          });

          const frameActions = await frame.evaluate(() => {
            const out = { accept: false, reject: false, run: false, stop: false };
            const btns = Array.from(document.querySelectorAll('button, [role="button"], a.action-label, .monaco-button'));
            for (const b of btns) {
              if (b.closest('.menubar, .part.titlebar, .part.statusbar, .part.activitybar, .explorer-folders-view, .terminal-outer-container, .monaco-editor, .settings-editor')) continue;
              const rect = b.getBoundingClientRect();
              if (rect.width === 0 || rect.height === 0) continue;
              if (b.disabled || b.getAttribute('aria-disabled') === 'true') continue;
              const candidates = [
                (b.innerText || '').trim(),
                (b.getAttribute('aria-label') || '').trim(),
                (b.getAttribute('title') || '').trim(),
              ].filter((s) => s && s.length <= 50);
              if (candidates.length === 0) continue;
              if (candidates.some((c) => /^(accept all|accept|apply all|apply|keep|allow)$/i.test(c) || /\b(accept|apply)\b/i.test(c))) out.accept = true;
              else if (candidates.some((c) => /^(reject all|reject|discard|decline|deny)$/i.test(c) || /\b(reject|discard|decline)\b/i.test(c))) out.reject = true;
              else if (candidates.some((c) => /^(run command|run|execute)$/i.test(c) || /\brun command\b/i.test(c))) out.run = true;
              else if (candidates.some((c) => /^(stop|cancel|abort|interrupt)(\s*\([^)]*\))?$/i.test(c) || /\b(stop generating|stop response|stop execution|stop agent|cancel generation|cancel request|cancel execution)\b/i.test(c))) out.stop = true;
            }
            return out;
          }).catch(() => ({}));
          if (frameActions.accept) pendingActions.accept = true;
          if (frameActions.reject) pendingActions.reject = true;
          if (frameActions.run) pendingActions.run = true;
          if (frameActions.stop) pendingActions.stop = true;

          if (result.conversationText) {
            if (!bestText || result.conversationText.length < bestText.length) {
              bestText = result.conversationText;
              bestHtml = result.conversationHtml || '';
              if (Array.isArray(result.items) && result.items.length > 0) {
                bestDomItems = result.items;
              }
            }
          } else if (bestDomItems.length === 0 && Array.isArray(result.items) && result.items.length > 0) {
            bestDomItems = result.items;
          }
        } catch {
          // Ignore cross-origin or detached frames.
        }
      }

      const hasFormattedDom = bestDomItems.some((m) =>
        /<(p|ul|ol|pre|code|h[1-4]|strong|table)\b/i.test(m.html)
      );
      if (hasFormattedDom) {
        return { messages: normalizeChatMessages(bestDomItems), pendingActions };
      }

      if (bestHtml) {
        const parsedHtml = parseConversationHtml(bestHtml);
        if (parsedHtml.length > 0) {
          return { messages: normalizeChatMessages(parsedHtml), pendingActions };
        }
      }

      if (bestText) {
        const parsed = parseConversationText(bestText);
        if (parsed.length > 0) {
          return { messages: normalizeChatMessages(parsed), pendingActions };
        }
      }

      return { messages: normalizeChatMessages(bestDomItems), pendingActions };
    });

    return { ok: true, messages, pendingActions };
  } finally {
    chatPollInFlight = false;
  }
}

async function findActionButton(page, action) {
  const rules = {
    accept: {
      exact: /^(accept all|accept|apply all|apply|keep|allow)$/i,
      partial: /\b(accept|apply)\b/i,
    },
    reject: {
      exact: /^(reject all|reject|discard|decline|deny)$/i,
      partial: /\b(reject|discard|decline)\b/i,
    },
    run: {
      exact: /^(run command|run|execute)$/i,
      partial: /\brun\b/i,
    },
    stop: {
      exact: /^(stop|cancel|abort|interrupt)$/i,
      partial: /\b(stop|cancel)\b/i,
    },
    'new-chat': {
      exact: /^(new chat|new conversation|start new chat|\+)$/i,
      partial: /\b(new chat|new conversation)\b/i,
    },
  };

  const rule = rules[action];
  if (!rule) return null;

  const buttonSelector = 'button, [role="button"], a.action-label, .monaco-button';
  let exactMatch = null;
  let partialMatch = null;

  for (const frame of page.frames()) {
    let buttons = [];
    try {
      buttons = await frame.locator(buttonSelector).all();
    } catch {
      continue;
    }

    for (const btn of buttons) {
      try {
        if (!(await btn.isVisible())) continue;

        const label = await btn.evaluate((node) => {
          const text = (node.innerText || node.textContent || '').trim();
          const aria = (node.getAttribute('aria-label') || '').trim();
          const title = (node.getAttribute('title') || '').trim();
          return { text, aria, title };
        });

        const candidates = [label.text, label.aria, label.title].filter(Boolean);
        if (candidates.some((c) => rule.exact.test(c))) {
          exactMatch = { locator: btn, label: label.text || label.aria || label.title };
        } else if (candidates.some((c) => rule.partial.test(c))) {
          partialMatch = { locator: btn, label: label.text || label.aria || label.title };
        }
      } catch {
        // Skip detached buttons
      }
    }
  }

  return exactMatch || partialMatch;
}

export async function performAction(cdpUrl, action, windowIndex = null) {
  const allowed = new Set([
    'accept',
    'reject',
    'run',
    'stop',
    'new-chat',
    'save',
    'escape',
    'enter',
  ]);
  if (!allowed.has(action)) {
    throw new Error(`Unsupported action: ${action}`);
  }

  return withBrowser(cdpUrl, async (browser) => {
    const page = await selectIdePage(browser, windowIndex);

    if (action === 'save') {
      const modKey = process.platform === 'darwin' ? 'Meta' : 'Control';
      await page.keyboard.press(`${modKey}+s`);
      return { ok: true, action, detail: `Pressed ${modKey}+s` };
    }
    if (action === 'escape') {
      await page.keyboard.press('Escape');
      return { ok: true, action, detail: 'Pressed Escape' };
    }
    if (action === 'enter') {
      await page.keyboard.press('Enter');
      return { ok: true, action, detail: 'Pressed Enter' };
    }

    const match = await findActionButton(page, action);
    if (match) {
      await match.locator.click({ timeout: DEFAULT_TIMEOUT_MS });
      return { ok: true, action, clickedLabel: match.label };
    }

    // Fallback keyboard shortcuts
    if (action === 'new-chat') {
      await page.keyboard.press('Control+Shift+l');
      return { ok: true, action };
    }
    if (action === 'accept' || action === 'run') {
      await page.keyboard.press('Control+Enter');
      return { ok: true, action };
    }
    if (action === 'reject' || action === 'stop') {
      await page.keyboard.press('Escape');
      return { ok: true, action };
    }

    return { ok: true, action };
  });
}

export async function captureScreenshot(cdpUrl, windowIndex = null) {
  return withBrowser(cdpUrl, async (browser) => {
    const page = await selectIdePage(browser, windowIndex);
    return await page.screenshot({ type: 'png', timeout: DEFAULT_TIMEOUT_MS });
  });
}

export async function clickAt(cdpUrl, xRatio, yRatio, windowIndex = null) {
  const xR = Number(xRatio);
  const yR = Number(yRatio);
  if (!Number.isFinite(xR) || !Number.isFinite(yR) || xR < 0 || xR > 1 || yR < 0 || yR > 1) {
    throw new Error('xRatio and yRatio must be numbers between 0 and 1.');
  }

  return withBrowser(cdpUrl, async (browser) => {
    const page = await selectIdePage(browser, windowIndex);
    const viewport =
      page.viewportSize() ||
      (await page.evaluate(() => ({
        width: window.innerWidth,
        height: window.innerHeight,
      })));

    const x = Math.round(xR * viewport.width);
    const y = Math.round(yR * viewport.height);
    await page.mouse.click(x, y);
    return { ok: true, x, y };
  });
}

export async function scrollPage(cdpUrl, direction = 'down', amount = 400, windowIndex = null) {
  const delta =
    direction === 'up'
      ? -Math.abs(Number(amount) || 400)
      : Math.abs(Number(amount) || 400);

  return withBrowser(cdpUrl, async (browser) => {
    const page = await selectIdePage(browser, windowIndex);
    const viewport =
      page.viewportSize() ||
      (await page.evaluate(() => ({
        width: window.innerWidth,
        height: window.innerHeight,
      })));

    await page.mouse.move(Math.round(viewport.width / 2), Math.round(viewport.height / 2));
    await page.mouse.wheel(0, delta);
    return { ok: true, direction, delta };
  });
}

const MODEL_BUTTON_REGEX =
  /\b(gemini|claude|gpt|o1|o3|o4|sonnet|opus|haiku|flash|pro|hydrogen|deepseek|llama|qwen|mistral|model)\b/i;
const MODEL_WHITELIST_REGEX =
  /\b(gemini|claude|gpt|o1|o3|o4|sonnet|opus|haiku|flash|pro|hydrogen|deepseek|llama|qwen|mistral|auto)\b/i;
const MODEL_EXCLUDE_REGEX =
  /^(settings|help|file|edit|view|selection|go|run|terminal|new chat|accept|reject|cancel|close|manage|upgrade|sign in|log in|more|learn more|default|send|stop)$/i;

function isValidModelLabel(rawText) {
  if (!rawText || typeof rawText !== 'string') return false;
  if (rawText.includes('\n') || rawText.includes('\r')) return false;
  const text = rawText.trim();
  if (text.length < 3 || text.length > 50) return false;
  if (MODEL_EXCLUDE_REGEX.test(text)) return false;
  return MODEL_WHITELIST_REGEX.test(text);
}

async function findModelPickerButton(page) {
  for (const frame of page.frames()) {
    let hasPrompt = false;
    try {
      hasPrompt = (await frame.locator(PROMPT_SELECTOR).count()) > 0;
    } catch {
      continue;
    }
    if (!hasPrompt) continue;

    let buttons = [];
    try {
      buttons = await frame.locator('button, [role="button"]').all();
    } catch {
      continue;
    }

    for (const btn of buttons) {
      try {
        if (!(await btn.isVisible())) continue;
        const info = await btn.evaluate((el) => {
          if (el.closest('.part.titlebar, .part.menubar, .part.activitybar, .part.sidebar, .part.statusbar')) {
            return null;
          }
          return {
            text: (el.innerText || el.textContent || '').trim(),
            aria: (el.getAttribute('aria-label') || '').trim(),
            title: (el.getAttribute('title') || '').trim(),
            haspopup: el.getAttribute('aria-haspopup') || '',
          };
        });
        if (!info) continue;
        const singleLineText = info.text.split('\n')[0].trim();
        const combined = [singleLineText, info.aria, info.title].filter(Boolean).join(' ');
        if (
          MODEL_BUTTON_REGEX.test(combined) ||
          (info.haspopup && /model|select/i.test(combined))
        ) {
          const cleanLabel = isValidModelLabel(singleLineText)
            ? singleLineText
            : isValidModelLabel(info.aria)
              ? info.aria
              : '';
          return { frame, button: btn, label: cleanLabel };
        }
      } catch {
        // skip
      }
    }
  }
  return null;
}

function parseModelMeta(raw, isDisabled) {
  const lines = String(raw || '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  const name = lines[0] || '';
  const rest = lines.slice(1).join(' · ');
  const combined = `${name} ${rest}`;

  const match5h = combined.match(/(\d{1,3}%\s*(?:left|used)?\s*(?:\(?\s*5\s*h(?:r|our)?\s*\)?)?|(?:5\s*h(?:r|our)?)\s*[:\-]?\s*\d{1,3}%)/i);
  const matchWeekly = combined.match(/((?:week(?:ly)?)\s*[:\-]?\s*\d{1,3}%|\d{1,3}%\s*(?:left|used)?\s*\(?\s*week(?:ly)?\s*\)?)/i);
  const isPaid = /\b(pro\s*only|paid|upgrade|plus|ultra)\b/i.test(combined) || Boolean(isDisabled);

  return {
    name,
    disabled: Boolean(isDisabled),
    isPaid,
    usage5h: match5h ? match5h[0].trim() : null,
    usageWeekly: matchWeekly ? matchWeekly[0].trim() : null,
    usageText: rest || null,
  };
}

async function collectModelOptions(pickerFrame) {
  const seen = new Set();
  const options = [];
  const optionSelector = [
    '[role="listbox"] [role="option"]',
    '[role="menu"] [role="menuitem"]',
    '[role="menu"] [role="menuitemradio"]',
    '[class*="popover" i] [role="option"]',
    '[class*="popover" i] button',
    '[class*="dropdown" i] [role="option"]',
    '[class*="dropdown" i] button',
    '[class*="model" i] [role="option"]',
  ].join(', ');

  let locs = [];
  try {
    locs = await pickerFrame.locator(optionSelector).all();
  } catch {
    return options;
  }

  for (const loc of locs) {
    try {
      if (!(await loc.isVisible())) continue;
      const info = await loc.evaluate((el) => {
        if (el.closest('.part.titlebar, .part.menubar, .part.activitybar, .part.statusbar, .settings-editor')) {
          return { raw: '', disabled: false };
        }
        const disabled =
          el.hasAttribute('disabled') ||
          el.getAttribute('aria-disabled') === 'true' ||
          /\bdisabled\b/i.test(el.className || '');
        return {
          raw: (el.innerText || el.textContent || '').trim(),
          disabled,
        };
      });
      const meta = parseModelMeta(info.raw, info.disabled);
      if (!isValidModelLabel(meta.name) || seen.has(meta.name)) continue;
      seen.add(meta.name);
      options.push({ text: meta.name, meta, locator: loc });
    } catch {
      // skip
    }
  }

  return options;
}

async function collectUsageSummary(pickerFrame) {
  try {
    return await pickerFrame.evaluate(() => {
      const containers = Array.from(
        document.querySelectorAll('[role="listbox"], [role="menu"], [class*="popover" i], [class*="dropdown" i]')
      );
      for (const el of containers) {
        const text = (el.innerText || '').trim();
        if (!text) continue;
        const lines = text
          .split(/\r?\n/)
          .map((l) => l.trim())
          .filter((l) => /\b(5\s*h|5\s*hr|weekly|quota|limit|reset)\b/i.test(l) && /\d+%|\d+[hm]/i.test(l));
        if (lines.length > 0) {
          return lines.slice(0, 2).join(' · ');
        }
      }
      return null;
    });
  } catch {
    return null;
  }
}

export async function getModels(cdpUrl, windowSelector = null) {
  return withBrowser(cdpUrl, async (browser) => {
    const page = await selectIdePage(browser, windowSelector);
    const picker = await findModelPickerButton(page);
    if (!picker) {
      return { ok: true, currentModel: null, models: [], modelDetails: [], usageSummary: null };
    }

    const currentModel = isValidModelLabel(picker.label) ? picker.label : null;
    let options = [];
    let usageSummary = null;

    try {
      await picker.button.click({ timeout: DEFAULT_TIMEOUT_MS });
      await page.waitForTimeout(350);
      options = await collectModelOptions(picker.frame);
      usageSummary = await collectUsageSummary(picker.frame);

      if (options.length === 0) {
        await page.keyboard.press('Escape').catch(() => {});
        await page.waitForTimeout(400);
        await picker.button.click({ timeout: DEFAULT_TIMEOUT_MS });
        await page.waitForTimeout(350);
        options = await collectModelOptions(picker.frame);
        usageSummary = await collectUsageSummary(picker.frame);
      }
    } finally {
      await page.keyboard.press('Escape').catch(() => {});
    }

    const models = options.map((o) => o.text);
    const modelDetails = options.map((o) => o.meta);
    if (currentModel && !models.includes(currentModel)) {
      models.unshift(currentModel);
      modelDetails.unshift({
        name: currentModel,
        disabled: false,
        isPaid: false,
        usage5h: null,
        usageWeekly: null,
        usageText: null,
      });
    }

    if (models.length === 0) {
      return { ok: true, currentModel: null, models: [], modelDetails: [], usageSummary: null };
    }

    return { ok: true, currentModel, models, modelDetails, usageSummary };
  });
}

export async function selectModel(cdpUrl, modelName, windowSelector = null) {
  if (!modelName || typeof modelName !== 'string') {
    throw new Error('modelName is required.');
  }

  return withBrowser(cdpUrl, async (browser) => {
    const page = await selectIdePage(browser, windowSelector);
    const picker = await findModelPickerButton(page);
    if (!picker) {
      throw new Error('Model picker button not found in the active Agent/Chat panel.');
    }

    await picker.button.click({ timeout: DEFAULT_TIMEOUT_MS });
    await page.waitForTimeout(250);

    const options = await collectModelOptions(picker.frame);
    const needle = modelName.trim().toLowerCase();
    const match =
      options.find((o) => o.text.toLowerCase() === needle) ||
      options.find((o) => o.text.toLowerCase().includes(needle));

    if (!match) {
      await page.keyboard.press('Escape').catch(() => {});
      throw new Error(`Model "${modelName}" not found in picker options.`);
    }

    await match.locator.click({ timeout: DEFAULT_TIMEOUT_MS });
    return { ok: true, currentModel: match.text };
  });
}

export async function attachFileToChat(
  cdpUrl,
  filePath,
  mimeType = 'application/octet-stream',
  filename = 'attachment',
  windowSelector = null
) {
  return withBrowser(cdpUrl, async (browser) => {
    const page = await selectIdePage(browser, windowSelector);

    // 1. Try locating an existing <input type="file"> in the chat frame or page
    for (const frame of page.frames()) {
      try {
        const fileInput = frame.locator('input[type="file"]').first();
        if ((await fileInput.count()) > 0) {
          await fileInput.setInputFiles(filePath);
          return { ok: true, filename, method: 'file-input' };
        }
      } catch {
        // continue
      }
    }

    // 2. Try clicking an attach/paperclip/+ button near the chat prompt and retry
    const attachSelectors = [
      'button[aria-label*="attach" i]',
      'button[title*="attach" i]',
      'button[aria-label*="image" i]',
      'button[aria-label*="add context" i]',
      'button[aria-label*="upload" i]',
    ];
    for (const frame of page.frames()) {
      for (const sel of attachSelectors) {
        try {
          const btn = frame.locator(sel).first();
          if (await btn.isVisible().catch(() => false)) {
            await btn.click({ timeout: DEFAULT_TIMEOUT_MS });
            await page.waitForTimeout(300);
            const fileInput = frame.locator('input[type="file"]').first();
            if ((await fileInput.count()) > 0) {
              await fileInput.setInputFiles(filePath);
              return { ok: true, filename, method: 'attach-button' };
            }
          }
        } catch {
          // continue
        }
      }
    }

    // 3. Fallback for images: focus chat input and dispatch synthetic ClipboardEvent('paste')
    if (mimeType && mimeType.startsWith('image/')) {
      const input = await findPromptInput(page);
      if (!input) {
        throw new Error('Could not find chat input to paste image.');
      }
      await input.click({ timeout: DEFAULT_TIMEOUT_MS });
      const b64 = (await fs.readFile(filePath)).toString('base64');
      await input.evaluate(
        (el, payload) => {
          const byteChars = atob(payload.b64);
          const byteNumbers = new Array(byteChars.length);
          for (let i = 0; i < byteChars.length; i++) {
            byteNumbers[i] = byteChars.charCodeAt(i);
          }
          const blob = new Blob([new Uint8Array(byteNumbers)], { type: payload.mimeType });
          const file = new File([blob], payload.filename, { type: payload.mimeType });
          const dt = new DataTransfer();
          dt.items.add(file);
          const pasteEvent = new ClipboardEvent('paste', {
            bubbles: true,
            cancelable: true,
            clipboardData: dt,
          });
          el.dispatchEvent(pasteEvent);
        },
        { b64, mimeType, filename }
      );
      return { ok: true, filename, method: 'clipboard-paste' };
    }

    throw new Error('No file upload input found in the active Antigravity chat panel.');
  });
}

export async function closeWindow(cdpUrl, windowSelector = null) {
  return withBrowser(cdpUrl, async (browser) => {
    const pages = await getIdePages(browser);
    if (pages.length <= 1) {
      const err = new Error('Cannot close the last remaining Antigravity IDE window.');
      err.statusCode = 400;
      throw err;
    }

    let targetPage = null;
    if (windowSelector !== null && windowSelector !== undefined && windowSelector !== '') {
      const idx = Number(windowSelector);
      if (Number.isInteger(idx) && idx >= 0 && idx < pages.length) {
        targetPage = pages[idx];
      } else if (typeof windowSelector === 'string') {
        const needle = windowSelector.toLowerCase();
        for (const p of pages) {
          const title = (await p.title().catch(() => '')).toLowerCase();
          if (title.includes(needle)) {
            targetPage = p;
            break;
          }
        }
      }
    }

    if (!targetPage) {
      targetPage = pages[pages.length - 1];
    }

    const closedTitle = await targetPage.title().catch(() => 'Antigravity');
    await targetPage.close();
    return { ok: true, closed: closedTitle };
  });
}
