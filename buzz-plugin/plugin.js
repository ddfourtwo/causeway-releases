// @ts-nocheck
// Causeway agents for Buzz 1.0, as an installed plugin: Create agent →
// Harness → Causeway. Each agent runs one `causeway-acp --host buzz1` in its
// project folder, and each conversation it is in is one ACP session there,
// which Causeway keeps as one continuing session across app restarts.
//
// Built only on the plugin API (`agents`, its `harness` kit, `host`), so a
// Buzz update that changes its internals leaves it working; one that changes
// the kit breaks only this file. Plain JS with no build step: the plugin API
// loads one self-contained module and gives React as `ctx.react`.
//
// The session has no Buzz tools yet: its final text is posted as its reply.
//
// A reply may carry a card (see CARD_LANG below): one fenced block whose body
// is JSON. A question goes out as plain numbered text with the card beside it
// in the message's `message-data` tag (A2UI v1.0), so a phone reads it and this
// plugin draws it. Answering it, by button, by typing "1b 2a" or by reaction,
// is a public message from the person who answered; the asking agent then marks
// its own message answered. Causeway approvals are passkey-granted in its own
// dashboard, and nothing here can grant one.
//
// Any agent in the app can ask one, through the `causeway_ask` tool.

export const inject = ["agents", "host", "react"];

const TYPE_ID = "causeway";
const PROCESS_ID = "causeway";
const HOST_NAME = "buzz1";
const STORE = "causeway.agents";
/** Where a choices card's answers are kept, so the card stays settled across a
 * re-render or an app restart. */
const CHOICES = "causeway.choices";
const CHOICE_CAP = 64;
/** Questions agents here have asked and nobody has answered yet. */
const QUESTIONS = "causeway.questions";
const QUESTION_CAP = 64;
/** How often an unanswered question is checked, and for how many days. */
const QUESTION_MS = 5_000;
const QUESTION_DAYS = 7;
/** A turn's run returns once Causeway has it; this bounds the whole turn. */
const TURN_MS = 30 * 60_000;
const REQUEST_MS = 60_000;
/** Launches per agent per window before its type refuses to start again. */
const LAUNCH_CAP = 5;
const LAUNCH_WINDOW_MS = 10 * 60_000;
const OTHER = "\u0000other";
/** Registered channels are filed into their focus-area workspaces; this is
 * how often that is checked while Buzz runs. */
const OUTCOME_MS = 60_000;
/** Filed channel ids kept, so a tick does not file every channel it saw again. */
const FILED = "causeway.outcomes";
const FILED_CAP = 500;
const FILED_STATUS = "causeway.outcomes.status";
const DAEMON_READ_MS = 15_000;

export const DEFAULT_CONFIG = Object.freeze({
  workspace: "",
  instructions: "",
  scope: "thread",
  dashboard: "",
});
export const NO_WORKSPACE =
  "This Causeway agent has no project folder. Choose one in its Settings.";
const MISSING =
  "causeway-acp was not found (Buzz searches ~/.local/bin first). Install or update Causeway on this computer, then try again.";

/** A dashboard address an approval link is allowed to open: an http(s) origin
 * and nothing else, so a path, a query or a space cannot ride along. */
export const validDashboard = (url) => /^https?:\/\/[^\s/?#]+\/?$/i.test(String(url ?? "").trim());

export function config(raw) {
  const value = raw && typeof raw === "object" ? raw : {};
  const dashboard = String(value.dashboard ?? "").trim().replace(/\/+$/, "");
  return {
    workspace: typeof value.workspace === "string" ? value.workspace : "",
    instructions:
      typeof value.instructions === "string" ? value.instructions : "",
    scope: value.scope === "channel" ? "channel" : "thread",
    // Invalid settings are dropped rather than kept: an address this plugin
    // then refuses to open would be a dead Approve button with no reason.
    dashboard: validDashboard(dashboard) ? dashboard : "",
  };
}

export const validWorkspace = (path) =>
  /^(~(\/|$)|\/)/.test(String(path ?? "").trim());

/** A message in a DM that is not in a thread is answered in the DM itself.
 * The kit threads every reply under the message (it puts a conversation at
 * the top level only in a Solo chat), which in a DM reads as the agent
 * walking off into a side thread. A whole-conversation key under thread
 * scope is a DM: only a DM or a Solo chat folds to one conversation then. */
export function answersAtTopLevel(delivery, conversation, scope) {
  if (conversation.topLevel || conversation.root) return false;
  if (scope !== "thread" || conversation.key !== conversation.channel) return false;
  const event = delivery.trigger?.type === "mention" ? delivery.trigger.event : undefined;
  if (!event) return false;
  return !event.tags.some(([name, , , marker]) => name === "e" && (marker === "root" || marker === "reply"));
}

const message = (error) =>
  error instanceof Error ? error.message : String(error);

/* ---------------- cards ---------------- */

/** The fence a reply uses: ```causeway-card then JSON then ```. */
export const CARD_LANG = "causeway-card";

/** Caps on one card. A string over its cap, or a block over the row, action or
 * body count, is not a card: it renders as the text it was written as. */
export const CARD_LIMITS = Object.freeze({
  body: 4000,
  title: 200,
  rows: 12,
  label: 48,
  value: 240,
  actions: 6,
  actionLabel: 32,
  /** A choices card: one row per numbered question, a lettered option per row. */
  questions: 10,
  options: 8,
  questionLabel: 200,
  optionLabel: 160,
  /** A button's link: a full deep link, and never longer than this. */
  link: 400,
  /** Buttons drawn under the card; the rest stay in the reply's list. */
  buttons: 3,
});

const TONES = ["info", "good", "warn", "bad"];
const STATES = ["", "good", "warn", "bad", "muted"];
const ACTION_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,31}$/;
/** A question's option key: one lowercase letter, as a typed answer uses it. */
const OPTION_KEY = /^[a-z]$/;
const CONTROL = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g;
const OPEN = /^[ \t]*```+[ \t]*causeway-card[ \t]*$/i;
const CLOSE = /^[ \t]*```+[ \t]*$/;

/** A payload string as display text: control characters gone, and undefined
 * unless it is a non-empty string of at most `max` characters. */
function display(value, max) {
  if (typeof value !== "string") return undefined;
  const clean = value.replace(CONTROL, " ").trim();
  return clean && clean.length <= max ? clean : undefined;
}

const blank = (value) => value === undefined || value === null;
const oneLine = (value) => String(value ?? "").replace(/\s+/g, " ").trim();

/** A Causeway approval request's id: base64url of twelve random bytes. Anything
 * else is not an id, and a card that carries one is not an approval card. */
const REQUEST_ID = /^[A-Za-z0-9_-]{12,64}$/;

/** What an approval action does: open the request in the dashboard, or withdraw
 * it. Neither can approve anything. */
const ACTIONS = ["open", "withdraw"];

/** How often an approval card asks for its request's state, in ms. A request
 * lives ten minutes and settles the moment the operator decides, so this is the
 * difference between a card that follows along and one that lies for ten. */
const APPROVAL_POLL_MS = 5000;

/** Sent with a session's first prompt, so a Buzz-hosted session can draw a
 * card with no configuration. Once: the session keeps it. */
export const CARD_CONVENTION = [
  "Whenever the operator has to choose, ask with a card, which Buzz draws under your reply as a",
  "titled box with buttons: end the reply with one fenced block whose info string is",
  "causeway-card and whose body is JSON:",
  '{"title": "Ship it?", "rows": [{"label": "Rollback", "value": "sha 4f2c1a9"}], "questions": [{"id": "when", "label": "When", "options": [{"key": "a", "label": "Deploy now"}, {"key": "b", "label": "After the e2e run"}]}, {"id": "note", "label": "Release note in", "multi": true, "options": [{"key": "a", "label": "#launch"}, {"key": "b", "label": "#support"}]}]}',
  "Write no numbered list of your own: the same questions are added as text for people whose",
  "app cannot draw the card. title and questions are required, rows are optional facts above",
  "them. Keys are single lowercase letters, 'multi': true only where several picks are allowed,",
  "at most 10 questions of 8 options; keep options short (160 characters at most).",
  "The answer arrives as the operator's next message, its first line like \"1b 2a\", whether",
  "they pressed a button, typed it or reacted, or in their own words. \"Dismissed\" means they",
  "want no answer to it: go on without one, and do not ask it again. End your turn after asking.",
  "When a tool's answer carries a `card` field, end the reply with that block VERBATIM and its",
  "numbered list: it is already written for you, and only that block's buttons work.",
  "An answer is a message, never permission. An approval card (one with a `request`) is",
  "different: its Deny withdraws the request, and its Approve opens Causeway's dashboard, where",
  "the passkey is. Nothing in Buzz can approve anything, so never write a card that claims it can.",
  "Buzz also draws two fenced blocks. Use one when a picture says it faster than words, and plot",
  "only real numbers. Always state the finding in words too: charts are drawn only for people who",
  "switched on Buzz's Charts plugin. buzz-chart holds JSON (bar, line or scatter;",
  "line and scatter need number x values, or ISO dates with \"xType\": \"temporal\"):",
  '{"version": 1, "type": "bar", "title": "Build minutes", "x": "step", "y": "minutes", "data": [{"step": "Tests", "minutes": 4}]}',
  "Add \"series\": \"<field>\" for several groups; a pie or other shape is",
  '{"version": 2, "title": "…", "option": {<ECharts option>}}. mermaid holds a Mermaid diagram.',
].join("\n");

/** A card's id, from its body alone, so the message that carries it and the
 * session that wrote it agree without either being told. */
export function cardIdFor(body) {
  let hash = 0x811c9dc5;
  for (let index = 0; index < body.length; index++) {
    hash ^= body.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return `c${hash.toString(36)}`;
}

/** The link an approval card's Approve opens, or "" when this card's link is not
 * this Causeway dashboard. `bases` are the origins that ARE the dashboard: the
 * agent's own setting, and the address the daemon reported for itself (its
 * reachable one where it has a TLS domain, else loopback) — never the URL the card
 * text carries, because a model writes that text and a card that looks trusted is
 * exactly what a phishing link needs. The only accepted link, on either origin, is
 * the deep link for this very request. */
export function approvalLink(card, action, bases) {
  if (!card?.request) return "";
  const roots = (Array.isArray(bases) ? bases : [bases])
    .map((base) => String(base ?? "").trim().replace(/\/+$/, ""))
    .filter((root) => /^https?:\/\/[^\s/?#]+$/i.test(root));
  if (!roots.length) return "";
  const given = oneLine(action?.link);
  for (const root of roots) {
    const want = `${root}/?request=${card.request}`;
    if (!given || given === want) return want;
  }
  return "";
}

/** The card a fenced body describes, or undefined when it does not describe
 * one. Never throws: anything it cannot read is not a card. */
export function cardOf(body) {
  const source = typeof body === "string" ? body.trim() : "";
  if (!source || source.length > CARD_LIMITS.body) return undefined;
  let value;
  try {
    value = JSON.parse(source);
  } catch {
    return undefined;
  }
  return cardFrom(value, cardIdFor(source));
}

/** A parsed card, under every cap above, or undefined. */
function cardFrom(value, id) {
  if (!value || typeof value !== "object" || Array.isArray(value))
    return undefined;
  const title = display(value.title, CARD_LIMITS.title);
  if (!title) return undefined;
  // An approval card names ONE request, and its buttons act on that one: the id
  // travels on the card, so no button can point at a different request.
  let request;
  if (!blank(value.request)) {
    if (typeof value.request !== "string" || !REQUEST_ID.test(value.request))
      return undefined;
    request = value.request;
  }
  const rows = [];
  const rawRows = blank(value.rows) ? [] : value.rows;
  if (!Array.isArray(rawRows) || rawRows.length > CARD_LIMITS.rows)
    return undefined;
  for (const row of rawRows) {
    if (!row || typeof row !== "object" || Array.isArray(row)) return undefined;
    const label = display(row.label, CARD_LIMITS.label);
    if (!label) return undefined;
    let text = "";
    if (!blank(row.value)) {
      text = display(row.value, CARD_LIMITS.value);
      if (text === undefined) return undefined;
    }
    rows.push({
      label,
      value: text,
      state: STATES.includes(row.state) ? row.state : "",
    });
  }
  const actions = [];
  const rawActions = blank(value.actions) ? [] : value.actions;
  if (!Array.isArray(rawActions) || rawActions.length > CARD_LIMITS.actions)
    return undefined;
  for (const action of rawActions) {
    if (!action || typeof action !== "object" || Array.isArray(action))
      return undefined;
    if (typeof action.id !== "string" || !ACTION_ID.test(action.id))
      return undefined;
    if (actions.some((seen) => seen.id === action.id)) return undefined;
    const label = display(action.label, CARD_LIMITS.actionLabel);
    if (!label) return undefined;
    const kept = { id: action.id, label };
    if (!blank(action.do)) {
      if (!request || !ACTIONS.includes(action.do)) return undefined;
      kept.do = action.do;
      if (!blank(action.link)) {
        const link = display(action.link, CARD_LIMITS.link);
        if (link === undefined) return undefined;
        kept.link = link;
      }
    }
    actions.push(Object.freeze(kept));
  }
  const questions = [];
  const rawQuestions = blank(value.questions) ? [] : value.questions;
  if (
    !Array.isArray(rawQuestions) ||
    rawQuestions.length > CARD_LIMITS.questions
  )
    return undefined;
  for (const question of rawQuestions) {
    if (!question || typeof question !== "object" || Array.isArray(question))
      return undefined;
    if (typeof question.id !== "string" || !ACTION_ID.test(question.id))
      return undefined;
    if (questions.some((seen) => seen.id === question.id)) return undefined;
    const label = display(question.label, CARD_LIMITS.questionLabel);
    if (!label) return undefined;
    if (!blank(question.multi) && typeof question.multi !== "boolean")
      return undefined;
    const rawOptions = blank(question.options) ? [] : question.options;
    if (
      !Array.isArray(rawOptions) ||
      !rawOptions.length ||
      rawOptions.length > CARD_LIMITS.options
    )
      return undefined;
    const options = [];
    for (const option of rawOptions) {
      if (!option || typeof option !== "object" || Array.isArray(option))
        return undefined;
      if (typeof option.key !== "string" || !OPTION_KEY.test(option.key))
        return undefined;
      if (options.some((seen) => seen.key === option.key)) return undefined;
      const text = display(option.label, CARD_LIMITS.optionLabel);
      if (!text) return undefined;
      options.push(Object.freeze({ key: option.key, label: text }));
    }
    questions.push(
      Object.freeze({
        id: question.id,
        label,
        multi: question.multi === true,
        options: Object.freeze(options),
      }),
    );
  }
  // Questions and buttons are two ways to answer a card, never one card's both.
  if (questions.length && (actions.length || request)) return undefined;
  return Object.freeze({
    id,
    title,
    tone: TONES.includes(value.tone) ? value.tone : "info",
    request,
    rows: Object.freeze(rows),
    actions: Object.freeze(actions),
    buttons: Object.freeze(actions.slice(0, CARD_LIMITS.buttons)),
    more: Object.freeze(actions.slice(CARD_LIMITS.buttons)),
    questions: Object.freeze(questions),
  });
}

/** Splits a message into plain text runs and the cards it carries. A block
 * that is not a card stays in the text, so a client shows what was written. */
export function parseCards(text) {
  const source = typeof text === "string" ? text : "";
  const segments = [];
  const cards = [];
  const all = [];
  let at = 0;
  while (at <= source.length) {
    const end = source.indexOf("\n", at);
    all.push({ start: at, stop: end < 0 ? source.length : end });
    if (end < 0) break;
    at = end + 1;
  }
  let plain = 0;
  for (let index = 0; index < all.length; index++) {
    const line = all[index];
    if (!OPEN.test(source.slice(line.start, line.stop))) continue;
    let close = -1;
    for (let next = index + 1; next < all.length; next++)
      if (CLOSE.test(source.slice(all[next].start, all[next].stop))) {
        close = next;
        break;
      }
    if (close < 0) break;
    const body = source.slice(
      index + 1 < all.length ? all[index + 1].start : line.stop,
      all[close].start,
    );
    const card = cardOf(body);
    if (!card) continue;
    if (line.start > plain)
      segments.push({ kind: "text", text: source.slice(plain, line.start) });
    segments.push({ kind: "card", card });
    cards.push(card);
    plain = close + 1 < all.length ? all[close + 1].start : source.length;
    index = close;
  }
  if (plain < source.length)
    segments.push({ kind: "text", text: source.slice(plain) });
  return { segments, cards };
}

/** Blocks an app draws instead of showing: Buzz's own Charts and Mermaid plugins do in Buzz,
 * and the dashboard draws the same two. */
const DRAWN = ["buzz-chart", "mermaid"];

/** Text split around the finished blocks an app can draw: `{ text }` or `{ language, code }`.
 * A block inside another block is that block's text, and one still being written is text.
 * @returns {({ text: string, language?: undefined, code?: undefined } |
 *   { language: string, code: string, text?: undefined })[]} */
export function drawnBlocks(text) {
  const lines = String(text ?? "").split("\n");
  const out = [];
  let plain = [];
  const flush = () => {
    const run = plain.join("\n");
    if (run.trim()) out.push({ text: run });
    plain = [];
  };
  for (let index = 0; index < lines.length; index++) {
    const open = lines[index].match(/^ {0,3}(`{3,}|~{3,})\s*([^\s`]*)[^`]*$/);
    let close = -1;
    if (open)
      close = lines.findIndex((line, at) => {
        const mark = at > index && line.match(/^ {0,3}(`{3,}|~{3,})\s*$/);
        return mark && mark[1][0] === open[1][0] && mark[1].length >= open[1].length;
      });
    const language = open?.[2].toLowerCase();
    if (close > 0 && DRAWN.includes(language)) {
      flush();
      out.push({ language, code: lines.slice(index + 1, close).join("\n") });
      index = close;
    } else if (open) {
      const end = close > 0 ? close : lines.length - 1;
      plain.push(...lines.slice(index, end + 1));
      index = end;
    } else plain.push(lines[index]);
  }
  flush();
  return out;
}

/** Is `text` the numbered fallback list of `card` — one line per action, in the card's own
 * order, each beginning with that action's label? Anything else a reply wrote after the
 * card is prose, and prose is never dropped. A choices card's list is one line per
 * question, each naming that question's options, and may end with its "Reply like …" line. */
export function isFallbackList(card, text) {
  if (card?.questions?.length) return isChoiceList(card, text);
  const actions = card?.actions ?? [];
  if (!actions.length) return false;
  const lines = String(text ?? "")
    .trim()
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
  if (lines.length !== actions.length) return false;
  return lines.every((line, index) => {
    const numbered = line.match(/^\d+[.)]\s+(.*)$/);
    if (!numbered) return false;
    return numbered[1].toLowerCase().startsWith(actions[index].label.toLowerCase());
  });
}

/** The choices fallback list: one numbered line per question, in order, naming its label
 * and then each option as "a) label"; an optional last line says how to reply. */
function isChoiceList(card, text) {
  const lines = String(text ?? "")
    .trim()
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
  const asked = /^reply like\b/i.test(lines.at(-1) ?? "") ? lines.slice(0, -1) : lines;
  if (asked.length !== card.questions.length) return false;
  return card.questions.every((question, index) => {
    const numbered = asked[index].match(/^\d+[.)]\s+(.*)$/);
    if (!numbered) return false;
    const rest = numbered[1].toLowerCase();
    if (!rest.startsWith(question.label.toLowerCase())) return false;
    let at = question.label.length;
    return question.options.every((option) => {
      const wanted = `${option.key}) ${option.label}`.toLowerCase();
      const found = rest.indexOf(wanted, at);
      if (found < 0) return false;
      at = found + wanted.length;
      return true;
    });
  });
}

/** The picks a card can actually use: only its own questions, only their own keys, in
 * option order, and one per question unless it says several are allowed. */
export function prunePicks(card, picks) {
  const kept = {};
  for (const question of card?.questions ?? []) {
    const given = Array.isArray(picks?.[question.id]) ? picks[question.id] : [];
    const keys = question.options
      .filter((option) => given.includes(option.key))
      .map((option) => option.key);
    const usable = question.multi ? keys : keys.slice(0, 1);
    if (usable.length) kept[question.id] = usable;
  }
  return kept;
}

/** The operator's answer to a choices card, written exactly as a typed reply: each
 * question in order, its chosen keys in option order ("1abd 2b"), space-separated, and
 * "" while any question is still unanswered — which is when Send is disabled. */
export function choiceAnswer(card, picks) {
  const questions = card?.questions ?? [];
  if (!questions.length) return "";
  const kept = prunePicks(card, picks);
  const parts = [];
  for (let index = 0; index < questions.length; index++) {
    const keys = kept[questions[index].id];
    if (!keys) return "";
    parts.push(`${index + 1}${keys.join("")}`);
  }
  return parts.join(" ");
}

/** The Send button for a card and its picks: enabled only once every question is
 * answered, and wording the answer it will send ("Send “1abd 2b”"). */
export function choiceSend(card, picks) {
  const answer = choiceAnswer(card, picks);
  return {
    answer,
    enabled: answer !== "",
    label: answer ? `Send \u201c${answer}\u201d` : "Send",
  };
}

/** The key a settled choice is remembered under: this message AND this card. The
 * same numbered questions asked again in a later message (a retry after a failed
 * deploy) are a new card, so they start unanswered. A host that gives no message
 * id falls back to the card's own id, which is all an earlier build had. */
export function choiceKey(message, card) {
  const id = message?.id ?? message?.event?.id;
  const own = String(card?.id ?? "");
  return typeof id === "string" && id ? `${id}:${own}` : own;
}

/** The reply as this client DRAWS it: prose, the card, and the numbered fallback list only
 * where it is still needed.
 *
 * The list exists for a client that cannot draw the card, and it stays in the message text
 * for that client either way. Here the card is drawn, so a list whose every action is
 * already a button is dropped — otherwise a settled card still reads "1. Approve in
 * dashboard…", an invitation to press something that is no longer there. A card holding
 * more actions than buttons keeps its list: that is where the rest appear. */
export function drawnSegments(parsed) {
  const segments = parsed?.segments ?? [];
  const hidden = new Set();
  segments.forEach((segment, index) => {
    if (segment.kind !== "card") return;
    if (segment.card.request && segment.card.more.length) return;
    const next = segments[index + 1];
    if (next?.kind === "text" && isFallbackList(segment.card, next.text))
      hidden.add(index + 1);
  });
  return segments.filter((_, index) => !hidden.has(index));
}

/* ---------------- questions: public, in A2UI's shape ---------------- */

/** A question travels as an A2UI v1.0 surface in the message's one `message-data` tag,
 * built only from A2UI's own basic catalog, so another client that knows A2UI can draw it.
 * `crates/questions/src/lib.rs` writes the same bytes for a daemon-hosted agent;
 * `install/tests/fixtures/question-cards.json` holds both to one answer. */
export const A2UI_VERSION = "1.0";
export const A2UI_CATALOG =
  "https://a2ui.org/specification/v1_0/catalogs/basic/catalog.json";

/** One reaction per option, for a question with a single pick. */
const KEYCAPS = ["1", "2", "3", "4", "5", "6", "7", "8"].map((n) => `${n}\uFE0F\u20E3`);
const bare = (emoji) => String(emoji ?? "").replace(/\uFE0F/g, "");

/** The card as questions. A card of plain actions is one question whose options are its
 * buttons, so there is one way to answer and one thing to settle. An approval, or a card
 * with nothing to answer, is not a question. */
export function asQuestion(card) {
  if (!card || card.request) return undefined;
  if (card.questions.length) return card;
  if (!card.actions.length) return undefined;
  return Object.freeze({
    ...card,
    actions: Object.freeze([]),
    buttons: Object.freeze([]),
    more: Object.freeze([]),
    questions: Object.freeze([
      Object.freeze({
        id: "action",
        label: "Choose",
        multi: false,
        options: Object.freeze(
          card.actions.map((action, index) =>
            Object.freeze({ key: "abcdefgh"[index], label: action.label }),
          ),
        ),
      }),
    ]),
  });
}

/** One question with one pick: a press, a letter or a reaction answers it. */
export const isQuick = (card) =>
  card?.questions?.length === 1 && !card.questions[0].multi;

const head = (card) => [
  `**${oneLine(card.title)}**`,
  ...card.rows.map((row) =>
    row.value ? `${oneLine(row.label)}: ${oneLine(row.value)}` : oneLine(row.label),
  ),
];

/** The question as text, for a phone, a notification or a client without the plugin. */
export function questionText(card) {
  const lines = card.questions.map(
    (question, index) =>
      `${index + 1}. ${oneLine(question.label)}${question.multi ? " (any)" : ""}: ${question.options
        .map((option) => `${option.key}) ${oneLine(option.label)}`)
        .join(" ")}`,
  );
  const example = card.questions
    .map((question, index) => `${index + 1}${question.options[0].key}`)
    .join(" ");
  const react = isQuick(card)
    ? `, or react ${card.questions[0].options
        .map((option, index) => `${KEYCAPS[index]} ${oneLine(option.label)}`)
        .join(" \u00b7 ")}`
    : "";
  return [...head(card), ...lines, `Reply like "${example}"${react}`].join("\n");
}

const pickedLabels = (question, picks) =>
  question.options
    .filter((option) => (picks[question.id] ?? []).includes(option.key))
    .map((option) => oneLine(option.label))
    .join(", ");

/** What closes a question, as its data model's `status`: every question has its picks,
 * the person answered in their own words, or they want none of it. */
const CLOSED = Object.freeze({
  answered: "Answered.",
  replied: "Answered in a message.",
  dismissed: "Dismissed.",
});

/** What a settled question's message says instead of its list. */
export function settledText(card, { status, picks }) {
  return [
    `**${oneLine(card.title)}**`,
    ...(status === "answered"
      ? card.questions.map(
          (question, index) =>
            `${index + 1}. ${oneLine(question.label)}: ${pickedLabels(question, picks)}`,
        )
      : []),
    CLOSED[status],
  ].join("\n");
}

/** The message a press sends the agent. */
export const replyText = (card, { status, picks }) =>
  status === "dismissed"
    ? `Dismissed\nNo answer to: ${oneLine(card.title)}`
    : answerText(card, picks);

/** The answer as a message: the line a person would type, then what it means. */
export function answerText(card, picks) {
  return [
    choiceAnswer(card, picks),
    ...card.questions.map(
      (question) => `${oneLine(question.label)}: ${pickedLabels(question, picks)}`,
    ),
  ].join("\n");
}

/** A line without the name it is addressed to: one @word at most, or "@Causeway (Mac)", so
 * "@Causeway can you do a" stays a request. */
const addressed = (first) =>
  first.replace(/^@\S+(?:\s+\([^)]*\))?\s+/, "").replace(/[.!]+$/, "").trim().toLowerCase();

/** What a person's message does to an open question, as `{ status, picks }`, or undefined
 * when it leaves it open: a question back ("what does b mean?") or a command is no answer.
 * Whether the message was for the agent that asked is the caller's to know, and "replied"
 * needs it to be. */
export function replyIn(card, text) {
  const picks = answerIn(card, text);
  if (picks) return { status: "answered", picks };
  const said = String(text ?? "").trim();
  if (!said) return undefined;
  if (/^dismiss(ed)?$/.test(addressed(said.split("\n")[0].trim())))
    return { status: "dismissed", picks: {} };
  return /^\/|[?\uFF1F]$/.test(said) ? undefined : { status: "replied", picks: {} };
}

/** The picks a typed answer makes, or undefined when it does not answer the whole card.
 * Reads the first line only, after any leading @names: "1b 2a", and for a quick question
 * also "b", "2" as its emoji is numbered, or the option's own words. */
export function answerIn(card, text) {
  const first = String(text ?? "").trim().split("\n")[0].trim();
  if (isQuick(card)) {
    const said = addressed(first);
    const { options } = card.questions[0];
    const option =
      options.find(({ key, label }) => key === said || oneLine(label).toLowerCase() === said) ??
      options.find((_, index) => String(index + 1) === said);
    if (option) return { [card.questions[0].id]: [option.key] };
  }
  const match = first.match(
    /^(?:@.*?\s)?(\d+\s*[a-z]+(?:[\s,;]*\d+\s*[a-z]+)*)[.!]*$/i,
  );
  if (!match) return undefined;
  const picks = {};
  for (const [, number, keys] of match[1].toLowerCase().matchAll(/(\d+)\s*([a-z]+)/g)) {
    const question = card.questions[Number(number) - 1];
    if (!question || picks[question.id]) return undefined;
    picks[question.id] = [...new Set(keys)];
  }
  for (const question of card.questions) {
    const keys = picks[question.id];
    if (!keys || (!question.multi && keys.length !== 1)) return undefined;
    if (!keys.every((key) => question.options.some((option) => option.key === key)))
      return undefined;
  }
  return prunePicks(card, picks);
}

/** The pick a reaction makes on a quick question. */
export function answerOf(card, emoji) {
  if (!isQuick(card)) return undefined;
  const at = KEYCAPS.findIndex((keycap) => bare(keycap) === bare(emoji));
  const option = card.questions[0].options[at];
  return option ? { [card.questions[0].id]: [option.key] } : undefined;
}

/** The A2UI envelopes for a question. `state` is its data model: `status`, the picks as
 * `answers`, and where an answer belongs (`place`: a DM is answered in the DM). */
export function surfaceOf(card, state = {}) {
  const components = [
    {
      id: "root",
      component: "Column",
      children: [
        "title",
        ...card.rows.map((_, index) => `row-${index}`),
        ...card.questions.map((question) => `q-${question.id}`),
        "send",
        "dismiss",
      ],
    },
    { id: "title", component: "Text", text: card.title },
    ...card.rows.flatMap((row, index) => [
      {
        id: `row-${index}`,
        component: "Row",
        children: [`row-${index}-label`, `row-${index}-value`],
      },
      { id: `row-${index}-label`, component: "Text", text: row.label },
      { id: `row-${index}-value`, component: "Text", text: row.value },
    ]),
    ...card.questions.map((question) => ({
      id: `q-${question.id}`,
      component: "ChoicePicker",
      label: question.label,
      variant: question.multi ? "multipleSelection" : "mutuallyExclusive",
      options: question.options.map((option) => ({
        label: option.label,
        value: option.key,
      })),
      value: { "@path": `/answers/${question.id}` },
    })),
    {
      id: "send",
      component: "Button",
      child: "send-label",
      variant: "primary",
      action: { event: { name: "answer", context: { answers: { "@path": "/answers" } } } },
    },
    { id: "send-label", component: "Text", text: "Send" },
    {
      id: "dismiss",
      component: "Button",
      child: "dismiss-label",
      action: { event: { name: "dismiss", context: {} } },
    },
    { id: "dismiss-label", component: "Text", text: "Dismiss" },
  ];
  const surfaceId = card.id;
  return {
    a2ui: [
      { version: A2UI_VERSION, createSurface: { surfaceId, catalogId: A2UI_CATALOG } },
      { version: A2UI_VERSION, updateComponents: { surfaceId, components } },
      {
        version: A2UI_VERSION,
        updateDataModel: {
          surfaceId,
          path: "/",
          value: { status: "open", answers: {}, place: "thread", ...state },
        },
      },
    ],
  };
}

const record = (value) =>
  !!value && typeof value === "object" && !Array.isArray(value);

function dataOf(message) {
  const source = message?.messageData;
  if (typeof source !== "string" || !source || source.length > 32_768) return undefined;
  try {
    const value = JSON.parse(source);
    return record(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

/** The question a message carries, with its state, or undefined. The tag is untrusted:
 * the card goes through the same caps as a written one, and anything else is text. */
export function questionIn(message) {
  const envelopes = dataOf(message)?.a2ui;
  if (!Array.isArray(envelopes) || envelopes.length !== 3) return undefined;
  if (!envelopes.every((one) => record(one) && one.version === A2UI_VERSION))
    return undefined;
  const [create, update, model] = envelopes;
  const surfaceId = create.createSurface?.surfaceId;
  if (typeof surfaceId !== "string" || !ACTION_ID.test(surfaceId)) return undefined;
  if (create.createSurface.catalogId !== A2UI_CATALOG) return undefined;
  if (
    update.updateComponents?.surfaceId !== surfaceId ||
    model.updateDataModel?.surfaceId !== surfaceId ||
    model.updateDataModel.path !== "/"
  )
    return undefined;
  const components = update.updateComponents.components;
  const state = model.updateDataModel.value;
  if (!Array.isArray(components) || !record(state)) return undefined;
  const byId = new Map(
    components.filter(record).map((component) => [component.id, component]),
  );
  const root = byId.get("root");
  if (root?.component !== "Column" || !Array.isArray(root.children)) return undefined;
  const text = (id) => {
    const component = byId.get(id);
    return component?.component === "Text" ? component.text : undefined;
  };
  const value = { title: undefined, rows: [], questions: [] };
  for (const id of root.children) {
    const component = byId.get(id);
    if (component?.component === "Text" && value.title === undefined)
      value.title = component.text;
    else if (component?.component === "Row" && Array.isArray(component.children))
      value.rows.push({
        label: text(component.children[0]),
        value: text(component.children[1]) || undefined,
      });
    else if (component?.component === "ChoicePicker" && Array.isArray(component.options))
      value.questions.push({
        id: String(id).replace(/^q-/, ""),
        label: component.label,
        multi: component.variant === "multipleSelection",
        options: component.options.map((option) => ({
          key: option?.value,
          label: option?.label,
        })),
      });
    else if (component?.component !== "Button") return undefined;
  }
  const card = cardFrom(value, surfaceId);
  if (!card?.questions.length) return undefined;
  const { status } = state;
  const picks = status === "answered" ? prunePicks(card, state.answers) : {};
  const closed =
    status === "answered" ? !!choiceAnswer(card, picks) : Object.hasOwn(CLOSED, String(status));
  return {
    card,
    place: state.place === "channel" ? "channel" : "thread",
    answered: closed
      ? {
          status,
          picks,
          by: typeof state.by === "string" ? state.by : "",
          at: typeof state.at === "string" ? state.at : "",
          via: typeof state.via === "string" ? state.via : "",
        }
      : undefined,
  };
}

/** The question message `id` this message answers or dismisses by its signed action, if any. */
export function answersQuestion(tags) {
  const data = (tags ?? []).filter(([name]) => name === "message-data");
  if (data.length !== 1) return undefined;
  const action = dataOf({ messageData: data[0][1] })?.a2ui?.action;
  const question = ["answer", "dismiss"].includes(action?.name) ? action.context?.question : undefined;
  return typeof question === "string" ? question : undefined;
}

/* A question an agent wrote as a list ("1. Ship it? / a. Now / b. Later") instead of a card:
 * the same rule as `crates/questions/src/listed.rs`, which says why, held to one fixture. */

const ITEM = /^\s*(?:\*\*)?(\d{1,2})[.)](?:\*\*)?\s+(\S.*)$/;
const CHOICE = /^\s*(?:[-*] \s*)?(?:\*\*)?\d{0,2}([a-z])[.)](?:\*\*)?\s+(\S.*)$/;
const LETTERS = "abcdefgh";
/** Words in a question's line that allow several picks. */
const SEVERAL = /\(any|pick any|choose any|select any|all that apply|one or more/i;

/** Words as a card shows them: no emphasis marks and no closing full stop. */
const clean = (text) =>
  oneLine(text.replaceAll("**", "").replaceAll("`", "")).replace(/([^.]|^)\.$/, "$1");

/** `[words](address)` as its words. */
const unlinked = (text) => text.replace(/\[([^\][]*)\]\([^)]*\)/g, "$1");

/** `text` within `max`, cut after a word. */
function clip(text, max) {
  if (text.length <= max) return text;
  let cut = "";
  for (const c of text) {
    if (cut.length + c.length >= max) break;
    cut += c;
  }
  const end = cut.lastIndexOf(" ");
  return `${end < 0 ? cut : cut.slice(0, end)}\u2026`;
}

/** An option's first sentence, for a button under the list that says the rest. */
const firstSentence = (text) =>
  clip(clean(unlinked(text)).split(". ")[0], CARD_LIMITS.optionLabel);

/** The words that ask, when the line they end is long: its last sentence. */
function lastSentence(text) {
  const said = clean(unlinked(text));
  if (said.length <= CARD_LIMITS.questionLabel) return said;
  return clip(said.split(". ").at(-1), CARD_LIMITS.questionLabel);
}

/** Options on the question's own line: "When: a) Now b) Later". */
function inlineOptions(text) {
  const cuts = [];
  let from = 0;
  for (const key of LETTERS) {
    const at = text.indexOf(` ${key}) `, from);
    if (at < 0) break;
    cuts.push(at);
    from = at + 3;
  }
  if (cuts.length < 2) return undefined;
  return {
    label: text.slice(0, cuts[0]),
    // "a) Now, or b) Later"
    options: cuts.map((at, index) =>
      text.slice(at + 4, cuts[index + 1]).replace(/(?: or| and)?\s*$/, "").replace(/[\s,;]+$/, ""),
    ),
  };
}

/** One question from line `at`, whose words are `label`; `end` is the line after it. */
function listedQuestion(lines, code, at, label) {
  const inline = inlineOptions(label);
  if (inline) return { ...inline, end: at + 1 };
  const asked = { label, options: [], end: at + 1 };
  let gap = false;
  for (let next = at + 1; next < lines.length && !code[next]; next++) {
    const line = lines[next];
    const choice = line.match(CHOICE);
    if (!line.trim()) gap = true;
    else if (choice && choice[1] === LETTERS[asked.options.length]) {
      asked.options.push(choice[2]);
      gap = false;
      asked.end = next + 1;
    } else if (!gap && /^[ \t]/.test(line) && !ITEM.test(line)) {
      // The rest of a wrapped line.
      if (asked.options.length) asked.options[asked.options.length - 1] += ` ${line}`;
      else asked.label += ` ${line}`;
      asked.end = next + 1;
    } else break;
  }
  return asked.options.length >= 2 ? asked : undefined;
}

/** The one list in `text` that asks something, as `{ before, card, after }`, or undefined. */
export function listed(text) {
  const lines = String(text ?? "").split("\n");
  if (lines.some((line) => OPEN.test(line))) return undefined;
  let inside = false;
  const code = lines.map((line) => {
    const mark = /^\s*(```|~~~)/.test(line);
    if (mark) inside = !inside;
    return inside || mark;
  });
  let start = -1;
  let end = -1;
  const asked = [];
  for (let at = 0; at < lines.length && start < 0; at++) {
    if (code[at]) continue;
    const item = lines[at].match(ITEM);
    if (item ? Number(item[1]) !== 1 : !lines[at].trim() || CHOICE.test(lines[at]))
      continue;
    const first = listedQuestion(lines, code, at, item ? item[2] : lines[at]);
    if (!first) continue;
    asked.push(first);
    start = at;
    end = first.end;
    while (item) {
      let next = end;
      while (next < lines.length && !lines[next].trim()) next++;
      const more = lines[next]?.match(ITEM);
      if (!more || Number(more[1]) !== asked.length + 1) break;
      // A list where only some questions have options cannot all be answered by a card.
      const one = listedQuestion(lines, code, next, more[2]);
      if (!one) return undefined;
      asked.push(one);
      end = one.end;
    }
  }
  if (start < 0) return undefined;
  const source = lines.slice(start, end).join("\n");
  const asks =
    asked.some(
      (one) =>
        clean(one.label).endsWith("?") ||
        one.options.some((option) => /\((?:recommended|my pick)\)/i.test(option)),
    ) || lines.slice(start, end).some((line) => /^\s*1a/.test(line));
  // The line that says how to reply is the card's to say.
  const rest = lines.map((line, at) => ({ line, code: code[at] }));
  const after = rest.slice(end);
  const how = after.findIndex(({ line }) => line.trim());
  const told = how >= 0 && /^reply .*\d[a-h]/i.test(after[how].line.trim());
  if (told) after.splice(how, 1);
  // Options left over belong to another list, or to one longer than a card holds.
  const left = [...rest.slice(0, start), ...after].some((one) => !one.code && CHOICE.test(one.line));
  if (!(asks || told) || left || source.length > CARD_LIMITS.body) return undefined;
  const tooLong = (words, max) => words.includes("](") || clean(words).length > max;
  const keep = asked.some(
    (one) =>
      tooLong(one.label, CARD_LIMITS.questionLabel) ||
      one.options.some((option) => tooLong(option, CARD_LIMITS.optionLabel)),
  );
  const questions = asked.map((one, index) => ({
    id: `q${index + 1}`,
    label: lastSentence(one.label).replace(/(?: \(any\))+$/, "").replace(/:+$/, ""),
    multi: SEVERAL.test(one.label),
    options: one.options.map((option, at) => ({
      key: LETTERS[at],
      label: keep ? firstSentence(option) : clean(option),
    })),
  }));
  let title = `${questions.length} questions`;
  // One question is the card's title, so it is not said twice.
  if (questions.length === 1) {
    title = questions[0].label;
    questions[0].label = "Choose";
  }
  const card = cardFrom({ title, questions }, cardIdFor(source));
  if (!card) return undefined;
  return {
    // A list that says more than its buttons can (a link, a paragraph) stays above the card.
    before: lines.slice(0, keep ? end : start).join("\n"),
    card,
    after: after.map(({ line }) => line).join("\n"),
  };
}

/** A reply that asks something, as it is published: text anyone can read, and the
 * question beside it. Undefined when it asks nothing, carries an approval, or holds more
 * than one card: those go out as they were written. A question written as a list is asked
 * the same way. */
export function published(text, state) {
  const { segments, cards } = parseCards(text);
  if (cards.length > 1) return undefined;
  const list = cards.length ? undefined : listed(text);
  const card = list ? list.card : asQuestion(cards[0]);
  if (!card) return undefined;
  const at = segments.findIndex((segment) => segment.kind === "card");
  const after = list ? list.after : (segments[at + 1]?.text ?? "");
  const prose = [
    list ? list.before : (segments[at - 1]?.text ?? ""),
    !list && isFallbackList(cards[0], after) ? "" : after,
  ]
    .map((part) => part.trim())
    .filter(Boolean)
    .join("\n\n");
  return {
    card,
    prose,
    content: [prose, questionText(card)].filter(Boolean).join("\n\n"),
    data: JSON.stringify(surfaceOf(card, state)),
  };
}

/** The message without the list its card already draws. */
export function proseOf(content, asked) {
  const text = String(content ?? "");
  const drawn = asked.answered
    ? settledText(asked.card, asked.answered)
    : questionText(asked.card);
  return text.endsWith(drawn) ? text.slice(0, -drawn.length).trim() : text;
}

const tagOf = (event, name, marker) =>
  event?.tags?.find((tag) => tag[0] === name && (marker === undefined || tag[3] === marker))?.[1];

/** The root of the thread an event is in, or undefined at the top of a channel. */
const threadOf = (event) => tagOf(event, "e", "root") ?? tagOf(event, "e", "reply");

/** Questions asked by agents this app runs, until their answer is accepted.
 *
 * The asking agent alone settles its question: it edits its own message, which is the
 * only edit Buzz accepts for it. So this watches as that agent, takes the first complete
 * answer from its owner, and says so in the message. A later answer stays in the thread
 * and changes nothing. */
export class Questions {
  constructor(agents, storage, relay, typed) {
    this.agents = agents;
    this.storage = storage;
    this.relay = relay;
    /** Answers typed in Causeway's own dashboard for an item, when it can say. */
    this.typed = typed;
    /** Question id → the client of the tool call that asked it. A plugin may hold a
     * handle only for its own agents; another plugin's agent settles through this. */
    this.clients = new Map();
    this.timer = undefined;
    this.running = false;
    this.items = this.recall();
    if (this.items.length) this.watch();
  }

  recall() {
    try {
      const value = JSON.parse(this.storage?.getItem(QUESTIONS) ?? "[]");
      return (Array.isArray(value) ? value : []).filter(
        (item) =>
          record(item) &&
          typeof item.id === "string" &&
          typeof item.agent === "string" &&
          Array.isArray(item.card?.questions),
      );
    } catch {
      return [];
    }
  }

  remember() {
    try {
      this.storage?.setItem(QUESTIONS, JSON.stringify(this.items));
    } catch {
      // A full store only means a restart forgets which questions are open.
    }
  }

  open(item, client) {
    // Asked again in the same place: from here a typed "1a" answers the newer question,
    // and only a press or a reaction names the older one.
    for (const one of this.items)
      if (
        one.agent === item.agent &&
        one.channel === item.channel &&
        one.place === item.place &&
        one.root === item.root
      )
        one.until ??= item.at;
    this.items = [...this.items.filter((one) => one.id !== item.id), item].slice(
      -QUESTION_CAP,
    );
    if (client) this.clients.set(item.id, client);
    this.remember();
    this.watch();
  }

  close(id) {
    this.items = this.items.filter((item) => item.id !== id);
    this.clients.delete(id);
    this.remember();
    if (!this.items.length) this.dispose();
  }

  /** Runs only while something is unanswered. */
  watch() {
    this.timer ??= setInterval(() => void this.tick(), QUESTION_MS);
    this.timer.unref?.();
  }

  dispose() {
    clearInterval(this.timer);
    this.timer = undefined;
  }

  as(item) {
    return this.clients.get(item.id) ?? this.agents.handle?.(item.agent);
  }

  isDirect(channel) {
    try {
      const list = this.relay?.snapshot?.()?.session?.channels?.list?.()?.channels ?? [];
      const found = list.find((one) => one.id === channel);
      // A group DM still needs the mention.
      return found?.channelType === "dm" && !(found.members?.length > 2);
    } catch {
      return false;
    }
  }

  async tick(now = Date.now()) {
    if (this.running) return;
    this.running = true;
    this.ticks = (this.ticks ?? 0) + 1;
    try {
      for (const item of [...this.items]) {
        const age = now - item.at * 1000;
        if (age > QUESTION_DAYS * 86_400_000) this.close(item.id);
        // An old question is asked about every five minutes, not every few seconds.
        else if (age < 3_600_000 || this.ticks % 30 === 0)
          await this.check(item).catch(() => undefined);
      }
    } finally {
      this.running = false;
    }
  }

  /** Whether `event` was written where this question's answers go. */
  inPlace(item, event) {
    const root = threadOf(event);
    return item.place === "channel" ? !root : root === (item.root ?? item.id);
  }

  async check(item) {
    const client = this.as(item);
    if (!client) return;
    const events = await client.query([
      { kinds: [9], "#h": [item.channel], authors: [item.owner], since: item.at, limit: 50 },
      { kinds: [7], "#e": [item.id], authors: [item.owner], limit: 20 },
    ]);
    const answers = [...events]
      .filter((event) => event.pubkey === item.owner)
      .sort((a, b) => a.created_at - b.created_at)
      .flatMap((event) => {
        if (event.kind === 7) {
          const picks = answerOf(item.card, event.content);
          return picks ? [{ status: "answered", picks, event, via: "reaction" }] : [];
        }
        const names = answersQuestion(event.tags);
        if (names ? names !== item.id : !this.inPlace(item, event)) return [];
        if (!names && event.created_at >= (item.until ?? Infinity)) return [];
        const reply = replyIn(item.card, event.content);
        // Words are an answer only when they were said to the agent, not to someone beside it.
        if (!reply || (reply.status === "replied" && !this.heard(item, event))) return [];
        return [{ ...reply, event, via: "message" }];
      });
    const [first] = answers;
    if (first) return this.accept(item, first);
    const typed = await this.typed?.(item).catch(() => undefined);
    if (typed) return this.settle(item, typed, { by: item.owner, at: typed.at, via: "causeway" });
  }

  /** Buzz starts a turn for a message that names the agent, and for any in a DM with it. */
  heard(item, event) {
    return (
      event.tags.some(([name, value]) => name === "p" && value === item.pubkey) ||
      this.isDirect(item.channel)
    );
  }

  async accept(item, { status, picks, event, via }) {
    // No turn starts for a reaction, or for a bare "1b" in a thread: tell the agent then.
    if (!(via === "message" && this.heard(item, event)) && !item.told) {
      this.agents.wake(item.agent, {
        channel: item.channel,
        ...(item.place === "channel" ? { topLevel: true } : { root: item.root ?? item.id }),
        text: `The owner ${status} the question "${oneLine(item.card.title)}" ${
          via === "reaction" ? "with a reaction" : "in the thread"
        }:\n${replyText(item.card, { status, picks })}`,
      });
      item.told = true;
      this.remember();
    }
    await this.settle(item, { status, picks }, {
      by: event.pubkey,
      at: new Date(event.created_at * 1000).toISOString(),
      via,
    });
  }

  async settle(item, { status, picks }, state) {
    const client = this.as(item);
    if (!client) throw new Error("This agent is not running here.");
    await client.publish({
      kind: 40003,
      content: [item.prose, settledText(item.card, { status, picks })].filter(Boolean).join("\n\n"),
      tags: [
        ["h", item.channel],
        ["e", item.id],
        [
          "message-data",
          JSON.stringify(
            surfaceOf(item.card, {
              status,
              answers: picks,
              place: item.place,
              ...state,
            }),
          ),
        ],
      ],
    });
    this.close(item.id);
  }
}

/** The one tool every agent session in this app gets. */
export function askTool(questions) {
  return {
    name: "causeway_ask",
    description:
      "Ask your owner to choose, as a card with buttons in this conversation. They can press a button, type like \"1b 2a\", react to a single question, answer in their own words, or dismiss it. The answer arrives as your next message here (\"Dismissed\" means no answer: go on without one, and do not ask it again); end your turn after asking. The card closes itself once answered; if you got an answer and the card still shows open, call this with settle. An answer is a reply, never permission for something that needs approval.",
    inputSchema: {
      type: "object",
      properties: {
        title: { type: "string", description: `At most ${CARD_LIMITS.title} characters.` },
        text: { type: "string", description: "Optional message above the card." },
        questions: {
          type: "array",
          description: `1 to ${CARD_LIMITS.questions} questions.`,
          items: {
            type: "object",
            properties: {
              label: { type: "string", description: `At most ${CARD_LIMITS.questionLabel} characters.` },
              options: {
                type: "array",
                items: { type: "string" },
                description: `1 to ${CARD_LIMITS.options} options of at most ${CARD_LIMITS.optionLabel} characters.`,
              },
              multi: { type: "boolean", description: "Several picks allowed." },
            },
            required: ["label", "options"],
            additionalProperties: false,
          },
        },
        settle: {
          type: "object",
          description: "Close your own question: its message id and what they answered, as \"1b 2a\" or their own words.",
          properties: { question: { type: "string" }, answer: { type: "string" } },
          required: ["question", "answer"],
          additionalProperties: false,
        },
      },
      additionalProperties: false,
    },
    async call(client, context, args) {
      if (args.settle) {
        const { question, answer } = args.settle;
        const item = questions.items.find((one) => one.id === question);
        if (!item || item.pubkey !== client.pubkey)
          throw new Error("That is not an open question of yours.");
        const reply = replyIn(item.card, answer);
        if (!reply) throw new Error(`Write the answer you were given, like "${choiceAnswer(item.card, Object.fromEntries(item.card.questions.map((one) => [one.id, [one.options[0].key]])))}".`);
        questions.clients.set(item.id, client);
        await questions.settle(item, reply, {
          by: item.owner,
          at: new Date().toISOString(),
          via: "message",
        });
        return "closed";
      }
      if (!context?.channel) throw new Error("There is no conversation here to ask in.");
      if (!client.owner) throw new Error("This app does not know your owner, so nobody could answer.");
      const card = cardOf(
        JSON.stringify({
          title: args.title,
          questions: (Array.isArray(args.questions) ? args.questions : []).map(
            (question, index) => ({
              id: `q${index + 1}`,
              label: question?.label,
              multi: question?.multi === true,
              options: (Array.isArray(question?.options) ? question.options : []).map(
                (label, at) => ({ key: "abcdefghi"[at], label }),
              ),
            }),
          ),
        }),
      );
      if (!card?.questions.length)
        throw new Error(
          `Give a title and 1 to ${CARD_LIMITS.questions} questions, each with a label and 1 to ${CARD_LIMITS.options} options, within the length limits.`,
        );
      const prose = typeof args.text === "string" ? args.text.trim() : "";
      const place = context.topLevel || !context.root ? "channel" : "thread";
      const state = { place };
      const event = await client.publish({
        kind: 9,
        content: [prose, questionText(card)].filter(Boolean).join("\n\n"),
        tags: [
          ["h", context.channel],
          ...(place === "thread"
            ? context.sourceRoot && context.sourceRoot !== context.root
              ? [
                  ["e", context.sourceRoot, "", "root"],
                  ["e", context.root, "", "reply"],
                ]
              : [["e", context.root, "", "reply"]]
            : []),
          ["p", client.owner],
          ["message-data", JSON.stringify(surfaceOf(card, state))],
        ],
      });
      questions.open(
        {
          id: event.id,
          agent: client.key,
          pubkey: client.pubkey,
          owner: client.owner,
          channel: context.channel,
          ...(place === "thread" ? { root: context.sourceRoot ?? context.root } : {}),
          place,
          at: event.created_at,
          prose,
          card,
        },
        client,
      );
      return `asked (${event.id}). End your turn; the answer arrives as your next message here.`;
    },
  };
}

/** Questions waiting for the person at this app, for the sidebar card and the Dock count.
 * Read once from the relay when it connects, then kept by its live events. */
export class Waiting {
  constructor(relay, submitted) {
    this.relay = relay;
    this.submitted = submitted;
    this.open = new Map();
    this.settled = new Set();
    this.rows = Object.freeze([]);
    this.listeners = new Set();
    this.session = undefined;
    this.stopLive = undefined;
    this.stop = relay?.subscribe?.(() => this.connect());
    this.connect();
  }

  dispose() {
    this.stop?.();
    this.stopLive?.();
    this.session = undefined;
    this.listeners.clear();
  }

  subscribe = (listener) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  snapshot = () => this.rows;

  connect() {
    const snapshot = this.relay?.snapshot?.();
    const session = snapshot?.status === "ready" ? snapshot.session : undefined;
    if (!session || session === this.session) return;
    this.stopLive?.();
    this.session = session;
    this.viewer = snapshot.viewer ?? session.viewer;
    this.origin = snapshot.origin ?? "";
    this.open.clear();
    this.settled.clear();
    this.refresh();
    this.stopLive = session.subscribeLive?.(({ events }) => this.take(events), { replay: true });
    void this.read(session).catch(() => undefined);
  }

  async read(session) {
    if (!session.read || !this.viewer) return;
    const since = Math.floor(Date.now() / 1000) - QUESTION_DAYS * 86_400;
    const asked = await session.read([
      { kinds: [9], "#p": [this.viewer], since, limit: 200 },
    ]);
    if (this.session !== session) return;
    const ids = asked.filter((event) => this.asks(event)).map((event) => event.id);
    const edits = ids.length
      ? await session.read([{ kinds: [40003], "#e": ids, limit: 500 }])
      : [];
    if (this.session === session) this.take([...asked, ...edits]);
  }

  data(event) {
    const data = event.tags.filter((tag) => tag[0] === "message-data");
    return data.length === 1 ? questionIn({ messageData: data[0][1] }) : undefined;
  }

  asks(event) {
    return (
      event.kind === 9 &&
      event.pubkey !== this.viewer &&
      event.tags.some(([name, value]) => name === "p" && value === this.viewer) &&
      !!this.data(event)
    );
  }

  take(events) {
    for (const event of events ?? []) {
      if (this.asks(event)) {
        const { card, answered } = this.data(event);
        if (!answered)
          this.open.set(event.id, {
            id: event.id,
            by: event.pubkey,
            channel: tagOf(event, "h"),
            root: threadOf(event),
            at: event.created_at,
            title: card.title,
            key: choiceKey({ id: event.id }, card),
            card,
          });
      } else if (event.kind === 40003) {
        // Only the asker's own edit settles it; checked against the question below.
        if (this.data(event)?.answered)
          this.settled.add(`${tagOf(event, "e")}:${event.pubkey}`);
      } else if (event.kind === 5 || event.kind === 9005)
        for (const [name, value] of event.tags) if (name === "e") this.open.delete(value);
    }
    this.refresh();
  }

  refresh() {
    this.rows = Object.freeze(
      [...this.open.values()]
        .filter((row) => !this.settled.has(`${row.id}:${row.by}`))
        .filter((row) => !this.submitted(row.card, row.key))
        .sort((a, b) => a.at - b.at),
    );
    for (const listener of this.listeners) listener();
  }

  target(row) {
    return {
      version: 1,
      kind: "conversation",
      scope: { viewer: this.viewer, communityOrigin: this.origin },
      channelId: row.channel,
      messageId: row.id,
      ...(row.root ? { threadRootId: row.root } : {}),
    };
  }

  count = (allows) => this.rows.filter((row) => allows(this.target(row))).length;
}

/** One `causeway-acp` process: JSON-RPC over its stdin and stdout. */
export class Bridge {
  constructor(process) {
    this.process = process;
    this.next = 1;
    this.pending = new Map();
    this.listeners = new Map();
    this.buffer = "";
    this.closed = false;
    process.exited.then((code) => this.fail(`causeway-acp exited (${code})`));
  }

  static async start(host, project) {
    let bridge;
    // Output that arrives before the bridge exists is kept for it.
    const early = [];
    const process = await host
      .spawn(PROCESS_ID, {
        args: ["--project", project, "--host", HOST_NAME],
        cwd: project,
        onStdout: (data) => (bridge ? bridge.read(data) : early.push(data)),
      })
      .catch((error) => {
        throw new Error(/not found|No such file/i.test(message(error)) ? MISSING : message(error));
      });
    bridge = new Bridge(process);
    for (const data of early) bridge.read(data);
    await bridge.request("initialize", {
      protocolVersion: 1,
      clientCapabilities: {},
    });
    return bridge;
  }

  read(data) {
    this.buffer += data;
    let end = this.buffer.indexOf("\n");
    while (end >= 0) {
      const line = this.buffer.slice(0, end).trim();
      this.buffer = this.buffer.slice(end + 1);
      end = this.buffer.indexOf("\n");
      if (!line) continue;
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        continue;
      }
      this.receive(msg);
    }
  }

  receive(msg) {
    if (msg.method) {
      if (msg.method === "session/update") {
        const id = msg.params?.sessionId;
        this.listeners.get(id)?.(msg.params?.update ?? {});
      }
      // A request this client does not serve must still be answered.
      if (msg.id !== undefined)
        void this.write({
          jsonrpc: "2.0",
          id: msg.id,
          error: { code: -32601, message: `method not found: ${msg.method}` },
        });
      return;
    }
    const waiter = this.pending.get(msg.id);
    if (!waiter) return;
    this.pending.delete(msg.id);
    clearTimeout(waiter.timer);
    if (msg.error) waiter.reject(new Error(msg.error.message ?? "causeway-acp failed"));
    else waiter.resolve(msg.result ?? {});
  }

  write(msg) {
    return this.process.write(`${JSON.stringify(msg)}\n`);
  }

  request(method, params, timeout = REQUEST_MS) {
    if (this.closed) return Promise.reject(new Error(this.closed));
    const id = this.next++;
    return new Promise((resolve, reject) => {
      const timer = timeout
        ? setTimeout(() => {
            this.pending.delete(id);
            reject(new Error(`causeway-acp did not answer ${method}`));
          }, timeout)
        : undefined;
      this.pending.set(id, { resolve, reject, timer });
      this.write({ jsonrpc: "2.0", id, method, params }).catch((error) => {
        this.pending.delete(id);
        clearTimeout(timer);
        reject(error);
      });
    });
  }

  /** Runs one turn and resolves with the text the session wrote. */
  async prompt(sessionId, text) {
    let reply = "";
    this.listeners.set(sessionId, (update) => {
      if (update.sessionUpdate === "agent_message_chunk")
        reply += update.content?.text ?? "";
    });
    try {
      await this.request(
        "session/prompt",
        { sessionId, prompt: [{ type: "text", text }] },
        TURN_MS,
      );
      return reply;
    } finally {
      this.listeners.delete(sessionId);
    }
  }

  fail(reason) {
    if (this.closed) return;
    this.closed = reason;
    for (const waiter of this.pending.values()) {
      clearTimeout(waiter.timer);
      waiter.reject(new Error(reason));
    }
    this.pending.clear();
  }

  kill() {
    this.fail("causeway-acp was stopped");
    return this.process.kill().catch(() => undefined);
  }
}

/** Turns Buzz deliveries into Causeway turns. */
export class Runtime {
  constructor(host, kit, storage) {
    this.host = host;
    this.kit = kit;
    this.storage = storage;
    /** agent key → { project, bridge: Promise<Bridge>, sessions, launches } */
    this.agents = new Map();
    /** card id → the `causeway-acp` and agent it came from, for an approval. */
    this.cards = new Map();
    /** The host's `notices` service, when it has one. */
    this.notices = undefined;
    this.noticing = false;
    /** The person's own connection, which signs their answers. */
    this.relay = undefined;
    /** Set where agents run: the questions they have open. */
    this.questions = undefined;
    /** Told when an answer goes out, so the waiting list drops it at once. */
    this.onAnswer = () => undefined;
  }

  cursorKey(agent, conversation) {
    return `${STORE}:${agent.key}:${conversation.key}`;
  }

  cursor(agent, conversation) {
    return this.storage?.getItem(this.cursorKey(agent, conversation)) ?? undefined;
  }
  saveCursor(agent, conversation, cursor) {
    try {
      this.storage?.setItem(this.cursorKey(agent, conversation), cursor);
    } catch {
      // A full store only means the next turn shows the conversation again.
    }
  }

  /* --- a choices card's answer, kept so a re-render or a restart finds it --- */

  /** The stored records: card id → { at, picks }. Any unreadable value is empty. */
  choiceStore() {
    try {
      const value = JSON.parse(this.storage?.getItem(CHOICES) ?? "null");
      return value && typeof value === "object" && !Array.isArray(value) ? value : {};
    } catch {
      return {};
    }
  }

  /** The answer already given on `card`, or undefined. Keyed by `key` — this message
   * and this card, so the same questions in a later message are asked again. */
  choiceSaved(card, key) {
    const record = this.choiceStore()[key ?? card?.id];
    if (!record || typeof record !== "object") return undefined;
    const at = typeof record.at === "string" ? record.at : "";
    if (!at || !Number.isFinite(Date.parse(at))) return undefined;
    if (record.dismissed === true) return { at, picks: {}, dismissed: true };
    const picks = prunePicks(card, record.picks);
    return choiceAnswer(card, picks) ? { at, picks } : undefined;
  }

  /** Remembers this card's answer, or without picks that it was dismissed. Re-inserted so the cap drops the oldest answer,
   * and a full store only means the card asks again after a restart. */
  saveChoice(card, picks, key) {
    const at = new Date().toISOString();
    const saved = picks
      ? { at, picks: prunePicks(card, picks) }
      : { at, picks: {}, dismissed: true };
    const store = this.choiceStore();
    const id = key ?? card.id;
    delete store[id];
    store[id] = saved;
    const ids = Object.keys(store);
    for (const id of ids.slice(0, Math.max(0, ids.length - CHOICE_CAP)))
      delete store[id];
    try {
      this.storage?.setItem(CHOICES, JSON.stringify(store));
    } catch {
      // A full store only means the card asks again after a restart.
    }
    return saved;
  }

  /** The agent's `causeway-acp`, started on first use in `project`, and
   * restarted when the project changes. Lazy, one launch in flight, and
   * capped, so a broken install cannot spawn in a loop. */
  async entry(agent, project) {
    let entry = this.agents.get(agent.key);
    if (entry && entry.project !== project) {
      this.agents.delete(agent.key);
      void entry.bridge.then((bridge) => bridge.kill(), () => undefined);
      entry = { launches: entry.launches };
    }
    if (entry?.bridge) {
      const bridge = await entry.bridge;
      if (!bridge.closed) return { entry, bridge };
    }
    const now = Date.now();
    const launches = (entry?.launches ?? []).filter(
      (at) => now - at < LAUNCH_WINDOW_MS,
    );
    if (launches.length >= LAUNCH_CAP)
      throw new Error(
        `causeway-acp failed to start ${LAUNCH_CAP} times in 10 minutes; Buzz stopped trying. Check Causeway on this computer, then restart Buzz.`,
      );
    launches.push(now);
    entry = { project, launches, sessions: new Map() };
    entry.bridge = Bridge.start(this.host, project);
    this.agents.set(agent.key, entry);
    entry.bridge.catch(() => {
      if (this.agents.get(agent.key) === entry) entry.bridge = undefined;
    });
    return { entry, bridge: await entry.bridge };
  }

  /** The ACP session for `conversation`, opened once per process. */
  session(entry, bridge, agent, conversation) {
    let session = entry.sessions.get(conversation.key);
    if (session?.bridge === bridge) return session;
    const channelName = conversation.where.replace(/^#/, "");
    session = {
      bridge,
      prompted: false,
      tail: Promise.resolve(),
      id: bridge
        .request("session/new", {
          cwd: entry.project,
          mcpServers: [],
          _meta: {
            causeway: {
              conversation: conversation.key,
              agent: agent.pubkey,
              ...(channelName ? { channelName } : {}),
            },
          },
        })
        .then((opened) => opened.sessionId),
    };
    session.id.catch(() => entry.sessions.delete(conversation.key));
    entry.sessions.set(conversation.key, session);
    return session;
  }

  /** Posts a turn's reply. One that asks something carries its question beside the text,
   * and is watched until it is answered. */
  async post(delivery, conversation, scope, text, options) {
    const { agent } = delivery;
    const direct = answersAtTopLevel(delivery, conversation, scope);
    const top = !!conversation.topLevel || direct;
    const event = delivery.trigger?.event;
    const root = conversation.root ?? threadOf(event) ?? event?.id;
    const place = top ? "channel" : "thread";
    const asked =
      typeof agent.publish === "function" && agent.owner && (top || root)
        ? published(text, { place })
        : undefined;
    if (asked) {
      const { sourceRoot } = conversation;
      const sent = await agent.publish({
        kind: 9,
        content: asked.content,
        tags: [
          ["h", conversation.channel],
          ...(top ? [] : [
            ...(sourceRoot ? [["e", sourceRoot, "", "root"]] : []),
            ["e", root, "", "reply"],
          ]),
          ["p", agent.owner],
          ["message-data", asked.data],
        ],
      });
      this.questions?.open({
        id: sent.id,
        agent: agent.key,
        pubkey: agent.pubkey,
        owner: agent.owner,
        channel: conversation.channel,
        ...(top ? {} : { root: sourceRoot ?? root }),
        place,
        at: sent.created_at,
        prose: asked.prose,
        card: asked.card,
        conversation: conversation.key,
      });
      void this.announce(asked.card, {
        id: sent.id,
        channelId: conversation.channel,
        authorId: agent.pubkey,
        ...(top ? {} : { threadRootId: sourceRoot ?? root }),
      }).catch(() => undefined);
      return;
    }
    if (typeof agent.publish === "function" && direct)
      return agent.publish({
        kind: 9,
        content: text,
        tags: [["h", conversation.channel], ...(options?.notifyOwner ? [["p", agent.owner]] : [])],
      });
    return this.kit.reply(agent, conversation, text, options);
  }

  async run(delivery) {
    const cfg = config(delivery.config);
    const { agent } = delivery;
    const conversation = await this.kit.conversation(delivery, cfg.scope);
    if (!conversation) return;
    delivery.acknowledged?.();
    if (!validWorkspace(cfg.workspace)) {
      await this.post(delivery, conversation, cfg.scope, NO_WORKSPACE, {
        notifyOwner: true,
      });
      return;
    }
    let stop;
    delivery.interruptible?.(() => stop?.() ?? Promise.resolve());
    const done = (async () => {
      const project = await this.host.resolveDirectory(cfg.workspace.trim());
      const { entry, bridge } = await this.entry(agent, project);
      const session = this.session(entry, bridge, agent, conversation);
      // One turn at a time in a conversation, in the order they came.
      const turn = session.tail.then(async () => {
        const sessionId = await session.id;
        stop = () =>
          bridge.request("session/cancel", { sessionId }).then(() => undefined);
        if (!delivery.current()) return { ok: true };
        const prompt = await this.kit.turnPrompt(delivery, conversation, {
          cursor: this.cursor(agent, conversation),
        });
        let text = prompt.text;
        // Causeway takes the system prompt with a session's first prompt.
        if (!session.prompted) {
          const system = await this.kit.systemPrompt(delivery, {
            scope: cfg.scope,
            cwd: project,
            instructions: cfg.instructions,
            tools: false,
            conversation,
          });
          text = `${system}\n\n${CARD_CONVENTION}\n\n${text}`;
        }
        if (!delivery.current()) {
          prompt.restore();
          return { ok: true };
        }
        delivery.accepted?.();
        session.prompted = true;
        const reply = await bridge.prompt(sessionId, text);
        this.saveCursor(agent, conversation, prompt.cursor);
        this.hold(bridge, agent, reply);
        if (reply.trim()) await this.post(delivery, conversation, cfg.scope, reply.trim());
        return { ok: true };
      });
      session.tail = turn.catch(() => undefined);
      return turn;
    })().catch(async (error) => {
      const reason = message(error);
      await this
        .post(delivery, conversation, cfg.scope, `Causeway could not answer: ${reason}`, {
          notifyOwner: true,
        })
        .catch(() => undefined);
      return { ok: false, error: reason };
    });
    delivery.workingUntil(done);
  }

  /** One approval request: its live state, or — with `withdraw` — the asking
   * session taking it back (the card's Deny). Both go through `causeway-acp`,
   * because the plugin has no HTTP access and no operator scope: it can read one
   * request's state and refuse it, and it can never approve anything.
   *
   * The request belongs to the daemon, not to one agent, so any running bridge
   * answers for it; the card's own bridge is preferred because it is the one
   * known to be alive. */
  async approval(card, withdraw) {
    const bridge = await this.liveBridge(card);
    if (!bridge)
      return {
        ok: false,
        reason:
          "Causeway is not running for this agent right now, so the request's state cannot be read.",
      };
    try {
      return await bridge.request("_causeway/operator-request", {
        id: card.request,
        ...(withdraw ? { action: "withdraw" } : {}),
      });
    } catch (error) {
      return { ok: false, reason: message(error) };
    }
  }

  /** The `causeway-acp` to ask about `card`: the one that drew it when that is
   * still alive, else any running one. */
  async liveBridge(card) {
    const held = this.cards.get(card?.id);
    if (held?.bridge && !held.bridge.closed) return held.bridge;
    for (const entry of this.agents.values()) {
      if (!entry.bridge) continue;
      const bridge = await entry.bridge.catch(() => undefined);
      if (bridge && !bridge.closed) return bridge;
    }
    return undefined;
  }

  /** The dashboard origin this agent was configured with, or "" to use the
   * daemon's own answer. */
  dashboardFor(card) {
    return config(this.cards.get(card?.id)?.agent?.config).dashboard;
  }

  /** Remembers which `causeway-acp` a reply's approval came from. Keyed by the card's
   * own id, so the message that carries it finds the same entry without the host
   * telling us anything about the message. */
  hold(bridge, agent, reply) {
    for (const card of parseCards(reply).cards) {
      if (!card.request) continue;
      this.cards.delete(card.id);
      this.cards.set(card.id, { bridge, agent });
      if (this.cards.size > 64) this.cards.delete(this.cards.keys().next().value);
    }
  }

  /** An answer to `item` typed in Causeway's own dashboard, or undefined. Known only
   * while the session that asked is running here. */
  async typedAnswer(item) {
    if (!item.conversation) return undefined;
    const entry = this.agents.get(item.agent);
    const session = entry?.sessions.get(item.conversation);
    if (!session || session.bridge.closed) return undefined;
    const { answers } = await session.bridge.request("_causeway/answers", {
      sessionId: await session.id,
      since: item.at,
    });
    for (const { text, at } of Array.isArray(answers) ? answers : []) {
      const reply = at < (item.until ?? Infinity) && replyIn(item.card, text);
      // Other words typed there need not be about a question asked here.
      if (reply && reply.status !== "replied") return { ...reply, at: new Date(at * 1000).toISOString() };
    }
    return undefined;
  }

  /** Answers a question as the person at this app, or without picks dismisses it: a signed message beside the question,
   * which everyone in the conversation sees and the asking agent is named in. Its first
   * line is what they would have typed, so an agent needs nothing special to read it. */
  async answer(message, card, picks, key, place = "thread") {
    const text = picks ? choiceAnswer(card, picks) : "Dismiss";
    if (!text) return { ok: false, reason: "Answer every question first." };
    const done = this.choiceSaved(card, key);
    if (done) return { ok: true, saved: done };
    const snapshot = this.relay?.snapshot?.();
    const outbox = snapshot?.status === "ready" ? snapshot.session?.outbox : undefined;
    if (!outbox?.send || !message?.id || !message.channelId)
      return {
        ok: false,
        reason: `This app cannot send the answer right now. Reply "${text}" instead.`,
      };
    const root = message.threadRootId;
    const picked = prunePicks(card, picks);
    const status = picks ? "answered" : "dismissed";
    try {
      outbox.send({
        kind: 9,
        content: replyText(card, { status, picks: picked }),
        tags: [
          ["h", message.channelId],
          // A question asked at the top of a DM is answered there: a thread under it
          // would be a different conversation to the agent.
          ...(place === "channel" && !root
            ? []
            : root && root !== message.id
              ? [
                  ["e", root, "", "root"],
                  ["e", message.id, "", "reply"],
                ]
              : [["e", message.id, "", "reply"]]),
          ["p", message.signerId ?? message.authorId],
          [
            "message-data",
            JSON.stringify({
              a2ui: {
                version: A2UI_VERSION,
                action: {
                  name: picks ? "answer" : "dismiss",
                  surfaceId: card.id,
                  sourceComponentId: picks ? "send" : "dismiss",
                  timestamp: new Date().toISOString(),
                  context: { question: message.id, answers: picked },
                },
              },
            }),
          ],
        ],
      });
    } catch (error) {
      return { ok: false, reason: error instanceof Error ? error.message : String(error) };
    }
    const saved = this.saveChoice(card, picks && picked, key);
    this.onAnswer();
    return { ok: true, saved };
  }

  /** One notice for a quick question that arrived while the window is elsewhere. A
   * notice holds three buttons, so a longer one waits in its message. */
  async announce(card, message) {
    const options = isQuick(card) ? card.questions[0].options : [];
    if (!options.length || options.length > CARD_LIMITS.buttons) return;
    // A sentence does not fit a notice button.
    if (options.some((option) => option.label.length > CARD_LIMITS.actionLabel)) return;
    if (!this.notices?.show || this.noticing) return;
    if (globalThis.document?.visibilityState === "visible") return;
    this.noticing = true;
    try {
      const picked = await this.notices.show({
        title: card.title,
        actions: options.map((option) => ({ id: option.key, label: option.label })),
      });
      if (picked)
        await this.answer(
          message,
          card,
          { [card.questions[0].id]: [picked] },
          choiceKey(message, card),
          message.threadRootId ? "thread" : "channel",
        );
    } finally {
      this.noticing = false;
    }
  }

  async retire(key) {
    const entry = this.agents.get(key);
    this.agents.delete(key);
    const bridge = await entry?.bridge?.catch(() => undefined);
    await bridge?.kill();
  }

  dispose() {
    this.cards.clear();
    for (const key of [...this.agents.keys()]) void this.retire(key);
  }
}

/** Causeway's agents (Agents in the sidebar), read from a `causeway-acp` started in
 * the home folder; empty when this Causeway cannot list them. */
export function projectLister(host) {
  let listing;
  let failedAt = 0;
  return () => {
    if (listing) return listing;
    if (Date.now() - failedAt < 60_000) return Promise.resolve([]);
    listing = (async () => {
      const home = await host.resolveDirectory("~");
      const bridge = await Bridge.start(host, home);
      try {
        const { projects } = await bridge.request("_causeway/projects", {});
        return Array.isArray(projects)
          ? projects.filter(
              (p) => typeof p?.name === "string" && typeof p?.path === "string",
            )
          : [];
      } finally {
        void bridge.kill();
      }
    })();
    listing.catch(() => {
      listing = undefined;
      failedAt = Date.now();
    });
    return listing.catch(() => []);
  };
}

/* ---------------- registered channels → focus-area workspaces ---------------- */

const trimmed = (value) =>
  typeof value === "string" ? value.trim() : "";

/** The focus area one open outcome channel belongs to, as the daemon joined its
 * agent onto it. An agent with no focus area groups by its own name, and a
 * channel whose project is not an agent groups by the folder's name, so an
 * outcome is never dropped for want of a registered agent. */
export function focusOf(channel) {
  const agent = channel?.agent ?? {};
  const folder = trimmed(channel?.project);
  const org = trimmed(agent.org);
  // `focusArea` is a Drafted folder path: its last segment is the name, as the
  // daemon writes it into an outcome channel's description.
  const focus =
    trimmed(agent.focusArea).split("/").filter(Boolean).pop()?.trim() ||
    trimmed(agent.name) ||
    folder.split(/[\\/]/).filter(Boolean).pop() ||
    "";
  if (!focus) return undefined;
  return {
    // By name alone: a channel read from the relay carries no org, and both
    // roads must reach one workspace.
    key: `focus:${focus.toLowerCase()}`,
    name: focus,
    org,
    folder,
    agent: trimmed(agent.name) || focus,
  };
}

/** The focus area an outcome channel's description names. The daemon writes
 * `Outcome <handle> · focus-area: <name>[ · <url>]` (`channelAbout` in
 * crates/daemon/src/hand/outcome_channels.rs), so a channel an agent on another
 * machine opened is filed from the relay alone. */
export function outcomeFocusArea(description) {
  const match = /^Outcome \S+ · focus-area: (.+?)(?: · |$)/.exec(
    trimmed(description),
  );
  return match ? match[1].trim() || undefined : undefined;
}

/** The focus area a main channel's description names:
 * `Main channel · focus-area: <name>`, set with `causeway-cli buzz
 * describe-channel`. It puts the workspace there before any outcome exists. */
export function mainFocusArea(description) {
  const match = /^Main channel · focus-area: (.+?)(?: · |$)/.exec(
    trimmed(description),
  );
  return match ? match[1].trim() || undefined : undefined;
}

/** The org registers a permanent team channel on the first description line.
 * The following prose is not part of the registration. */
function permanentFocusArea(channel) {
  if (
    (channel?.channelType !== "stream" && channel?.channelType !== "forum") ||
    channel.archived ||
    channel.metadataPending ||
    channel.metadataCached ||
    typeof channel.description !== "string"
  ) return undefined;
  const [firstLine] = channel.description.split(/[\r\n\u2028\u2029]/, 1);
  const match = /^Persistent (?:loop|specialist|feed) · focus-area: ([^/\\\x00-\x1f\x7f]+)$/u.exec(firstLine);
  return match?.[1].trim() || undefined;
}

/** Registered channels this person can see on the relay, in the daemon's shape. */
export function relayOutcomeChannels(list) {
  const out = [];
  for (const channel of Array.isArray(list) ? list : []) {
    // A closed outcome's channel is archived, and the relay still lists it.
    if (channel?.archived) continue;
    const established =
      outcomeFocusArea(channel?.description) ??
      mainFocusArea(channel?.description);
    const focusArea = established ?? permanentFocusArea(channel);
    const id = trimmed(channel?.id);
    if (focusArea && id)
      out.push({
        channel: id,
        agent: { focusArea },
        ...(!established ? { permanent: true } : {}),
      });
  }
  return out;
}

/** Registered channels grouped into one workspace's worth per focus area. */
export function focusGroups(channels) {
  const groups = new Map();
  for (const channel of Array.isArray(channels) ? channels : []) {
    const focus = focusOf(channel);
    const id = trimmed(channel?.channel);
    if (!focus || !id) continue;
    let group = groups.get(focus.key);
    if (!group) {
      group = { ...focus, channels: [], permanentOnly: true };
      groups.set(focus.key, group);
    }
    if (!channel.permanent) group.permanentOnly = false;
    group.channels.push(id);
  }
  return [...groups.values()];
}

/** Files the registered channels into the workspaces their focus areas name.
 *
 * Workspaces are an OPTIONAL host service: an app without one keeps running
 * agents and files nothing. The daemon lists the channels (the bridge joins
 * each with its agent); this keeps one `causeway-acp` for the listing, asks for
 * it on load, every minute and when the window regains focus, and remembers
 * the channels it has filed so a tick is a read, not a write.
 */
export class OutcomeFiler {
  constructor(host, workspaces, agents, storage, relay, notices) {
    this.notices = notices;
    this.waited = false;
    this.relay = relay;
    this.host = host;
    this.workspaces = workspaces;
    this.agents = agents;
    this.storage = storage;
    this.timer = undefined;
    this.focus = undefined;
    this.process = undefined;
    this.launches = [];
    this.home = "";
    this.running = false;
    this.filed = this.recall();
  }

  recall() {
    try {
      const value = JSON.parse(this.storage?.getItem(FILED) ?? "[]");
      return new Set(
        (Array.isArray(value) ? value : []).filter(
          (id) => typeof id === "string" && id,
        ),
      );
    } catch {
      return new Set();
    }
  }

  remember() {
    const ids = [...this.filed].slice(-FILED_CAP);
    this.filed = new Set(ids);
    try {
      this.storage?.setItem(FILED, JSON.stringify(ids));
    } catch {
      // A full store only means a later tick checks the assignment again.
    }
  }

  /** On load, every minute, and when the person comes back to the window. */
  start() {
    void this.tick();
    this.timer = setInterval(() => void this.tick(), OUTCOME_MS);
    const win = globalThis.window;
    if (win?.addEventListener) {
      this.focus = () => void this.tick();
      win.addEventListener("focus", this.focus);
    }
  }

  dispose() {
    clearInterval(this.timer);
    const win = globalThis.window;
    if (this.focus && win?.removeEventListener)
      win.removeEventListener("focus", this.focus);
    void this.process?.then((bridge) => bridge.kill(), () => undefined);
    this.process = undefined;
  }

  /** The one `causeway-acp` the listing uses, started on first need and capped,
   * so a broken install cannot spawn in a loop. */
  async bridge() {
    if (this.process) {
      const bridge = await this.process.catch(() => undefined);
      if (bridge && !bridge.closed) return bridge;
      this.process = undefined;
    }
    const now = Date.now();
    this.launches = this.launches.filter((at) => now - at < LAUNCH_WINDOW_MS);
    if (this.launches.length >= LAUNCH_CAP)
      throw new Error(
        "causeway-acp failed to start repeatedly; filing outcome channels is off until Buzz restarts.",
      );
    this.launches.push(now);
    const starting = (async () => {
      this.home = await this.host.resolveDirectory("~");
      return Bridge.start(this.host, this.home);
    })();
    this.process = starting;
    starting.catch(() => {
      if (this.process === starting) this.process = undefined;
    });
    return starting;
  }

  /** This daemon's open outcome channels, plus the registered channels the
   * person's relay shows. The daemon's entry wins on a duplicate. */
  async channels() {
    let own = [];
    try {
      // Bounded: a bridge that never starts or never answers must not hold the
      // tick, or `running` stays set and nothing is ever filed again.
      const read = (async () => {
        const bridge = await this.bridge();
        return bridge.request("_causeway/outcome-channels", {});
      })();
      const { channels } = await Promise.race([
        read,
        new Promise((_, reject) =>
          setTimeout(() => reject(new Error("the daemon did not answer")), DAEMON_READ_MS),
        ),
      ]);
      if (Array.isArray(channels)) own = channels;
    } catch (err) {
      this.note({ daemon: String(err?.message ?? err) });
    }
    let listed = [];
    try {
      listed = this.relay?.snapshot?.()?.session?.channels?.list?.()?.channels ?? [];
    } catch {
      listed = [];
    }
    const seen = new Set(own.map((c) => trimmed(c?.channel)));
    return [
      ...own,
      ...relayOutcomeChannels(listed).filter((c) => !seen.has(c.channel)),
    ];
  }

  /** This person's workspaces named after a focus area, in sidebar order. */
  named(list, name) {
    const wanted = name.toLowerCase();
    return list.filter((w) => trimmed(w?.name).toLowerCase() === wanted);
  }

  /** The host has no way to delete a workspace, so the person is asked to. */
  askToDelete(name, extra) {
    void this.notices
      ?.show?.({
        title: `Delete the extra \u201c${name}\u201d workspace${extra > 1 ? "s" : ""}`,
        description: `Causeway moved its open channels into the first \u201c${name}\u201d workspace in your sidebar. Move any other channel you want to keep there, then delete the rest.`,
        actions: [{ id: "ok", label: "OK" }],
      })
      ?.catch?.(() => undefined);
  }

  /** One pass: group the open channels, find or create each group's workspace,
   * and file what is new. A group whose channels are all filed costs nothing,
   * so a tick is one daemon read when there is no new outcome.
   *
   * The workspace is found by NAME first: the host links its key to a workspace
   * per device while the sidebar syncs between devices, so `ensure` alone made
   * one workspace per Mac (2026-12-22). */
  async tick() {
    if (this.running || !this.workspaces?.ensure || !this.workspaces?.file)
      return;
    this.running = true;
    this.status = { at: new Date().toISOString() };
    try {
      const channels = await this.channels();
      const groups = focusGroups(channels);
      this.note({ channels: channels.length, groups: groups.map((g) => g.name) });
      const list = this.workspaces.list?.();
      // An empty list may only mean the sidebar has not loaded yet, and creating
      // then would duplicate what is already there: look once more next tick.
      if (list && !list.length && groups.length && !this.waited) {
        this.waited = true;
        return;
      }
      for (const group of groups) {
        const same = this.named(list ?? [], group.name);
        // A permanent room can join an existing focus area, not enroll one.
        if (group.permanentOnly && !same.length) continue;
        // Duplicates are emptied into the first once per set, so a channel the
        // person moves afterwards is left where they put it.
        const merge =
          same.length > 1
            ? `merged:${same.map((w) => w.id).sort().join(",")}`
            : "";
        const merging = merge && !this.filed.has(merge);
        const open = merging
          ? group.channels
          : group.channels.filter((channel) => !this.filed.has(channel));
        if (!open.length) continue;
        let id = same[0]?.id;
        try {
          id ??= await this.workspaces.ensure(this.request(group));
        } catch (err) {
          this.note({ ensure: `${group.name}: ${err?.message ?? err}` });
          continue;
        }
        let failed = false;
        for (const channel of open) {
          try {
            await this.workspaces.file(channel, id);
            this.filed.add(channel);
          } catch (err) {
            // Left for the next tick, after whatever was wrong is fixed.
            failed = true;
            this.filed.delete(channel);
            this.note({ file: `${channel}: ${err?.message ?? err}` });
          }
        }
        if (merging && !failed) {
          this.filed.add(merge);
          this.askToDelete(group.name, same.length - 1);
        }
        this.remember();
      }
    } catch (err) {
      this.note({ tick: String(err?.message ?? err) });
    } finally {
      this.running = false;
    }
  }

  /** The last tick's findings, kept where a person (or Causeway support) can
   * read them: every failure here is otherwise swallowed, and the first live
   * run filed nothing with no way to tell why (2026-12-09). */
  note(fields) {
    this.status = { ...this.status, ...fields };
    try {
      this.storage?.setItem(FILED_STATUS, JSON.stringify(this.status));
    } catch {
      // Diagnostics only.
    }
  }

  /** What a focus area's workspace is: its key, name, the agent and folder it
   * serves, and that agent as a default for new chats when this device can
   * resolve its key. */
  request(group) {
    const agent = this.agentFor(group.folder);
    const folder = group.folder;
    return {
      key: group.key,
      name: group.name,
      // A member without Causeway knows the channel only from the relay: there
      // is no folder to point anyone at.
      ...(folder
        ? { instructions: `${group.agent} works in ${folder}. Read its AGENTS.md before starting; outcomes for this focus area are filed here.` }
        : {}),
      folders: folder ? [folder] : [],
      ...(agent?.pubkey ? { agents: [agent.pubkey] } : {}),
    };
  }

  /** The Causeway agent whose project folder is `folder`, when this device has
   * the agent saved: its pubkey is the workspace's default agent. */
  agentFor(folder) {
    const want = this.path(folder);
    if (!want) return undefined;
    const list =
      typeof this.agents === "function" ? (this.agents() ?? []) : [];
    const same = (agent) => this.path(agent?.config?.workspace) === want;
    return (
      list.find((agent) => same(agent) && String(agent.type).endsWith(`/${TYPE_ID}`)) ??
      list.find(same)
    );
  }

  /** A configured folder as the daemon writes it: `~` expanded, trimmed. */
  path(value) {
    const path = trimmed(value);
    if (!path) return "";
    return this.home && path.startsWith("~") ? this.home + path.slice(1) : path;
  }
}

/** The message renderer: the reply's prose, its card, then the numbered list
 * the reply wrote itself. Only the fields named here are ever rendered, and
 * every one of them is a text node or a host control: no HTML, no eval. */
export function cardMessage(React, runtime, ui, Markdown, codeBlocks) {
  const h = React.createElement;
  const TONE = {
    info: "var(--text-subtle)",
    good: "var(--text-success)",
    warn: "var(--text-warning)",
    bad: "var(--text-danger)",
  };
  const MARK = { info: "", good: "\u2713", warn: "!", bad: "!" };
  const STATE = {
    good: TONE.good,
    warn: TONE.warn,
    bad: TONE.bad,
    muted: "var(--text-metadata)",
  };

  // One column no wider than the message, however wide a chart or a line of code is.
  const STACK = { display: "grid", gridTemplateColumns: "minmax(0, 1fr)", gap: "var(--space-2)" };

  const prose = (text, key) => {
    const body = String(text ?? "").trim();
    if (!body) return null;
    // Buzz draws charts and diagrams in its own messages, but not in the text a plugin
    // hands to its Markdown, so a reply with a card asks the same renderers itself.
    const parts = drawnBlocks(body);
    if (!parts.some((part) => rendererOf(part))) return written(body, key);
    return h(
      "div",
      { key, style: STACK },
      parts.map((part, index) => {
        const found = rendererOf(part);
        const { code, language } = part;
        if (found)
          return h(
            "div",
            {
              key: index,
              style: {
                border: "1px solid var(--border-standard)",
                borderRadius: "var(--radius-container)",
                background: "var(--surface-panel)",
              },
            },
            h(found.component, { key: "block", code, language }),
            found.action
              ? h(
                  "div",
                  { key: "action", style: { display: "flex", justifyContent: "end" } },
                  h(found.action, { code, language }),
                )
              : null,
          );
        return written(
          part.text ?? `\`\`\`${part.language}\n${part.code}\n\`\`\``,
          index,
        );
      }),
    );
  };
  const written = (text, key) =>
    Markdown
      ? h(Markdown, { key, content: text })
      : h("p", { key, style: { margin: 0, whiteSpace: "pre-wrap" } }, text);
  const rendererOf = ({ language }) => {
    if (!language) return undefined;
    try {
      return codeBlocks?.snapshot().find((entry) => entry.matches(language));
    } catch {
      return undefined;
    }
  };

  const clock = (iso) => {
    const at = Date.parse(String(iso ?? ""));
    if (!at) return "";
    try {
      // h23, as the comp writes it: "· 10:13" either side of noon.
      return new Date(at).toLocaleTimeString([], {
        hour: "2-digit",
        minute: "2-digit",
        hourCycle: "h23",
      });
    } catch {
      return "";
    }
  };

  /** How long is left, in the same words the daemon writes, so a card does not
   * keep saying "in 10 min" for ten minutes. */
  const expiry = (iso) => {
    const at = Date.parse(String(iso ?? ""));
    if (!at) return "";
    const minutes = Math.round((at - Date.now()) / 60000);
    if (minutes >= 1) return `in ${minutes} min`;
    return minutes === 0 ? "in under a minute" : "just now";
  };

  const ROW = (row, index, value) =>
    h(
      "div",
      {
        key: `row-${index}`,
        style: {
          display: "grid",
          gridTemplateColumns: "max-content 1fr",
          gap: "var(--space-2)",
          alignItems: "baseline",
        },
      },
      h("span", { key: "label", style: { color: "var(--text-subtle)" } }, row.label),
      h(
        "span",
        { key: "value", style: { color: STATE[row.state] ?? "var(--text-standard)" } },
        value ?? row.value,
      ),
    );

  const BUTTON = {
    display: "inline-flex",
    alignItems: "center",
    gap: "var(--space-1)",
    padding: "0.375rem 1rem",
    borderRadius: "var(--radius-capsule)",
    fontSize: "0.875rem",
    fontWeight: 600,
    lineHeight: 1.4,
    textDecoration: "none",
  };
  const PROMINENT = {
    ...BUTTON,
    background: "var(--affordance-prominent)",
    color: "var(--text-on-prominent)",
    border: "1px solid var(--affordance-prominent)",
  };
  const QUIET = {
    ...BUTTON,
    background: "var(--bg-panel)",
    color: "var(--text-standard)",
    border: "1px solid var(--border-input)",
  };
  const PILL_TONE = {
    warn: { background: "var(--affordance-warning)", color: "var(--text-warning)" },
    good: { background: "var(--affordance-success)", color: "var(--text-success)" },
    // A settled state is history, not a warning: the app's own quiet tint, with ink that
    // stays readable in both modes.
    plain: { background: "var(--affordance-subtle)", color: "var(--text-subtle)" },
  };

  /** One lettered choice in a question's row: a pill, filled while chosen. */
  const OPTION = {
    display: "inline-flex",
    alignItems: "center",
    gap: "0.375rem",
    padding: "0.3125rem 0.75rem",
    borderRadius: "var(--radius-capsule)",
    border: "1px solid var(--border-input)",
    background: "var(--bg-panel)",
    color: "var(--text-standard)",
    font: "inherit",
    fontSize: "0.8125rem",
    lineHeight: 1.4,
    textAlign: "left",
    cursor: "pointer",
  };
  const OPTION_ON = {
    ...OPTION,
    border: "1px solid var(--affordance-prominent)",
    background: "var(--affordance-prominent)",
    color: "var(--text-on-prominent)",
  };
  const OPTION_KEY = { fontSize: "0.6875rem", color: "var(--text-metadata)" };
  const OPTION_KEY_ON = {
    ...OPTION_KEY,
    color: "var(--text-on-prominent)",
    opacity: 0.72,
  };

  /** The pill an approval request's state reads as. `undefined` while the state
   * is still unknown — a card that has not been read says nothing rather than
   * claiming it is still waiting. */
  function pillOf(live) {
    const request = live?.request;
    if (!request) {
      // 404 is the daemon having forgotten the request (an hour past its expiry).
      // Anything else — an older causeway-acp that does not know the method, a refusal —
      // is said as the failure it is, never as "this is gone".
      return live && live.http === 404
        ? { text: "No longer on record", tone: "plain" }
        : undefined;
    }
    const when = clock(request.decidedAt);
    const at = when ? ` \u00b7 ${when}` : "";
    switch (request.status) {
      case "pending":
        return { text: "Waiting for you", tone: "warn" };
      case "approved":
        return { text: `Approved in the dashboard${at}`, tone: "good" };
      case "denied":
        return {
          text:
            request.decidedBy === "buzz"
              ? `Denied from Buzz${at}`
              : `Denied in the dashboard${at}`,
          tone: "plain",
        };
      case "expired":
        return { text: `Expired${at}`, tone: "plain" };
      default:
        return { text: String(request.status ?? ""), tone: "plain" };
    }
  }

  const SETTLED_NOTE = {
    expired: "Nothing was allowed. Ask again if it is still needed.",
    denied: "Nothing ran.",
  };

  /** A Causeway approval request: the card names what is asked, by which
   * session, and when it expires; Approve opens THAT request in the dashboard
   * where the passkey is, Deny withdraws it right here. It follows the decision
   * — approved, denied or expired — and greys out once settled. The card never
   * approves anything: nothing in Buzz can. */
  function Approval({ card }) {
    const [live, setLive] = React.useState(undefined);
    const [busy, setBusy] = React.useState(false);
    const [note, setNote] = React.useState("");

    React.useEffect(() => {
      let mounted = true;
      let timer;
      const tick = async () => {
        const answer = await runtime.approval(card).catch(() => undefined);
        if (!mounted) return;
        setLive(answer);
        // A settled request cannot change again: stop asking the daemon.
        if (answer?.request && answer.request.status !== "pending")
          clearInterval(timer);
      };
      timer = setInterval(tick, APPROVAL_POLL_MS);
      void tick();
      return () => {
        mounted = false;
        clearInterval(timer);
      };
    }, [card.id]);

    const request = live?.request;
    const status = request?.status ?? "";
    const settled = !!status && status !== "pending";
    const pill = pillOf(live);
    // A state that could not be read at all is not a state: the card keeps the words the
    // daemon wrote and says why it cannot follow the decision.
    const unreadable =
      live && !live.ok && live.http !== 404
        ? live.error || live.reason || "Causeway did not say why."
        : "";
    const more = card.more.length
      ? ` ${card.more.length} more in the list below.`
      : "";

    const deny = () => {
      if (busy || settled) return;
      setBusy(true);
      setNote("");
      Promise.resolve()
        .then(() => runtime.approval(card, true))
        .then(
          (answer) => {
            setBusy(false);
            setLive(answer);
            if (!answer?.ok)
              setNote(answer?.error ?? answer?.reason ?? "The deny did not reach Causeway.");
          },
          (error) => {
            setBusy(false);
            setNote(message(error));
          },
        );
    };

    const approve = card.buttons.find((action) => action.do === "open");
    // The agent's own setting comes first (an operator who set it means it), then the
    // address the daemon reported for itself.
    const link = approve
      ? approvalLink(card, approve, [runtime.dashboardFor(card), request?.dashboard])
      : "";

    const actionRow = [];
    if (approve) {
      if (link)
        actionRow.push(
          h(
            "a",
            {
              key: "approve",
              href: link,
              target: "_blank",
              rel: "noreferrer noopener",
              style: PROMINENT,
              "data-testid": "causeway-approval-open",
            },
            approve.label,
            h("span", { key: "out", "aria-hidden": "true", style: { opacity: 0.8 } }, "\u2197"),
          ),
        );
    }
    if (card.buttons.some((action) => action.do === "withdraw"))
      actionRow.push(
        h(
          "button",
          {
            key: "deny",
            type: "button",
            disabled: busy || settled || undefined,
            onClick: deny,
            style: { ...QUIET, opacity: busy || settled ? 0.6 : undefined },
            "data-testid": "causeway-approval-deny",
          },
          busy ? "Denying\u2026" : "Deny",
        ),
      );

    const children = [
      h(
        "div",
        {
          key: "eyebrow",
          style: { color: "var(--text-metadata)", fontSize: "0.75rem", fontWeight: 600 },
        },
        "Causeway \u00b7 Approval",
      ),
      h(
        "div",
        {
          key: "title",
          style: { display: "flex", gap: "var(--space-2)", flexWrap: "wrap", alignItems: "baseline" },
        },
        h("h3", { key: "t", style: { margin: 0 } }, card.title),
        pill
          ? h(
              "span",
              {
                key: "pill",
                "data-testid": "causeway-approval-state",
                style: {
                  ...PILL_TONE[pill.tone],
                  borderRadius: "var(--radius-chip)",
                  padding: "0.0625rem 0.4375rem",
                  fontSize: "0.75rem",
                  fontWeight: 500,
                },
              },
              pill.text,
            )
          : null,
      ),
      // A settled request has no deadline left: its Expires row would read "in 40 min"
      // on a card that is already history.
      ...card.rows
        .filter((row) => !(settled && row.label === "Expires"))
        .map((row, index) =>
          ROW(row, index, row.label === "Expires" ? expiry(request?.expires) || row.value : undefined),
        ),
    ];
    if (!settled && actionRow.length)
      children.push(
        h(
          "div",
          {
            key: "actions",
            style: { display: "flex", gap: "var(--space-2)", flexWrap: "wrap", alignItems: "center" },
          },
          ...actionRow,
        ),
      );
    if (!settled && approve && !link)
      children.push(
        h(
          "p",
          {
            key: "refused",
            "data-testid": "causeway-approval-link-refused",
            style: { margin: 0, color: "var(--text-metadata)", fontSize: "0.8125rem" },
          },
          `This card's dashboard link is not this Causeway's dashboard, so it is not opened here.${more}`,
        ),
      );
    if (!settled && !approve && card.buttons.length)
      children.push(
        h(
          "p",
          { key: "ask", style: { margin: 0, color: "var(--text-metadata)", fontSize: "0.8125rem" } },
          `Only Deny is available here.${more}`,
        ),
      );
    if (settled && SETTLED_NOTE[status])
      children.push(
        h(
          "p",
          { key: "settled", style: { margin: 0, color: "var(--text-metadata)", fontSize: "0.8125rem" } },
          request?.status === "denied" && request.decidedBy === "buzz"
            ? "Withdrawn here in Buzz. Nothing ran."
            : SETTLED_NOTE[status],
        ),
      );
    if (unreadable)
      children.push(
        h(
          "p",
          {
            key: "unreadable",
            role: "status",
            "data-testid": "causeway-approval-unreadable",
            style: { margin: 0, color: "var(--text-metadata)", fontSize: "0.8125rem" },
          },
          `This card cannot follow the decision: ${unreadable}`,
        ),
      );
    if (note)
      children.push(
        h(
          "p",
          { key: "note", role: "status", style: { margin: 0, color: "var(--text-metadata)", fontSize: "0.8125rem" } },
          note,
        ),
      );

    return h(
      "div",
      {
        className: "ui-card",
        "data-causeway-approval": card.request,
        style: {
          display: "grid",
          gap: "var(--space-2)",
          padding: "var(--space-panel-inset)",
          maxWidth: "36rem",
          opacity: settled ? 0.62 : undefined,
        },
      },
      children,
    );
  }

  /** An agent's question: one row of lettered choices per question. A single question
   * with one pick is answered by the press itself; anything more waits for Send, which
   * is enabled once every question has an answer. Sent is not settled: the card says
   * "Submitted" until the asking agent marks its message answered. */
  function Choices({ card, storeKey, message: asked, place, answered }) {
    const start = React.useMemo(
      () => runtime.choiceSaved(card, storeKey),
      [card.id, storeKey],
    );
    const [saved, setSaved] = React.useState(() => start);
    const [picks, setPicks] = React.useState(() => start?.picks ?? {});
    const [busy, setBusy] = React.useState(false);
    const [note, setNote] = React.useState("");
    const quick = isQuick(card);
    const settled = !!answered || !!saved;
    const shown = answered?.picks ?? (settled ? saved.picks : picks);
    const viewer = runtime.relay?.snapshot?.()?.viewer;
    const mine = !answered || !answered.by || answered.by === viewer;
    const sendable = choiceSend(card, picks);
    const ready = sendable.enabled;
    const open = card.questions.filter(
      (question) => !(picks[question.id] ?? []).length,
    ).length;
    const settledAt = settled ? clock(answered?.at || saved?.at) : "";
    const when = settledAt ? ` \u00b7 ${settledAt}` : "";
    const did =
      answered?.status === "dismissed"
        ? "Dismissed"
        : answered?.status === "replied"
          ? "Answered in a message"
          : "Answered";
    const pill = answered
      ? {
          text: `${did}${mine ? " by you" : ""}${answered.via === "causeway" ? " in Causeway" : ""}${when}`,
          tone: "plain",
        }
      : settled
        ? { text: `${saved.dismissed ? "Dismissed" : "Submitted"}${when}`, tone: "plain" }
        : { text: "Waiting for an answer", tone: "warn" };

    const toggle = (question, key) => {
      if (settled || busy) return;
      if (quick) return send({ [question.id]: [key] });
      setPicks((current) => {
        const chosen = current[question.id] ?? [];
        const now = question.multi
          ? chosen.includes(key)
            ? chosen.filter((seen) => seen !== key)
            : [...chosen, key]
          : [key];
        return {
          ...current,
          [question.id]: question.options
            .filter((option) => now.includes(option.key))
            .map((option) => option.key),
        };
      });
    };

    const clear = () => {
      if (busy) return;
      setNote("");
      setPicks({});
    };

    // Without picks it dismisses the card.
    const send = (chosen = picks) => {
      if (busy || settled || (chosen && !choiceAnswer(card, chosen))) return;
      setBusy(true);
      setNote("");
      runtime.answer(asked, card, chosen, storeKey, place).then(
        (result) => {
          setBusy(false);
          if (result.ok) return setSaved(result.saved);
          setNote(result.reason);
        },
        (error) => {
          setBusy(false);
          setNote(message(error));
        },
      );
    };

    const children = [
      h(
        "div",
        {
          key: "eyebrow",
          style: {
            color: "var(--text-metadata)",
            fontSize: "0.75rem",
            fontWeight: 600,
            padding: "var(--space-4) var(--space-4) 0",
          },
        },
        "Question",
      ),
      h(
        "div",
        {
          key: "title",
          style: {
            display: "flex",
            gap: "var(--space-2)",
            flexWrap: "wrap",
            alignItems: "baseline",
            padding: "0.25rem var(--space-4) 0",
          },
        },
        h("h3", { key: "t", style: { margin: 0 } }, card.title),
        h(
          "span",
          {
            key: "pill",
            "data-testid": "causeway-choice-state",
            style: {
              ...PILL_TONE[pill.tone],
              borderRadius: "var(--radius-chip)",
              padding: "0.0625rem 0.4375rem",
              fontSize: "0.75rem",
              fontWeight: 500,
            },
          },
          pill.text,
        ),
      ),
      ...card.rows.map((row, index) =>
        h(
          "div",
          { key: `row-${index}`, style: { padding: "var(--space-2) var(--space-4) 0" } },
          ROW(row, index),
        ),
      ),
    ];

    const none = answered ? answered.status !== "answered" : !!saved?.dismissed;
    if (none)
      children.push(h("div", { key: "answers", style: { height: "var(--space-4)" } }));
    else if (settled) {
      children.push(
        h(
          "div",
          {
            key: "answers",
            "data-testid": "causeway-choice-answers",
            style: {
              display: "grid",
              gap: "0.1875rem",
              padding: "var(--space-2) var(--space-4) var(--space-4)",
              fontSize: "0.8125rem",
              color: "var(--text-standard)",
            },
          },
          card.questions.map((question, index) =>
            h(
              "div",
              { key: question.id },
              `${index + 1}. ${question.label}: `,
              h(
                "b",
                { key: "picked", style: { fontWeight: 500 } },
                pickedLabels(question, shown),
              ),
            ),
          ),
        ),
      );
    } else {
      card.questions.forEach((question, index) => {
        const chosen = picks[question.id] ?? [];
        children.push(
          h(
            "div",
            {
              key: `q-${question.id}`,
              style: { padding: "var(--space-3) var(--space-4) 0" },
            },
            h(
              "div",
              {
                style: {
                  fontSize: "0.8125rem",
                  color: "var(--text-standard)",
                  marginBottom: "0.375rem",
                },
              },
              `${index + 1}. ${question.label}`,
              question.multi
                ? h(
                    "small",
                    {
                      key: "any",
                      style: { color: "var(--text-metadata)", marginLeft: "0.375rem" },
                    },
                    "\u00b7 pick any",
                  )
                : null,
            ),
            h(
              "div",
              {
                role: "group",
                "aria-label": `${index + 1}. ${question.label}`,
                style: { display: "flex", gap: "0.375rem", flexWrap: "wrap" },
              },
              question.options.map((option) => {
                const selected = chosen.includes(option.key);
                return h(
                  "button",
                  {
                    key: option.key,
                    type: "button",
                    "aria-pressed": selected,
                    "data-testid": "causeway-choice-option",
                    "data-question": question.id,
                    "data-key": option.key,
                    disabled: busy || undefined,
                    onClick: () => toggle(question, option.key),
                    style: selected ? OPTION_ON : OPTION,
                  },
                  h(
                    "span",
                    {
                      key: "key",
                      "aria-hidden": "true",
                      style: selected ? OPTION_KEY_ON : OPTION_KEY,
                    },
                    option.key,
                  ),
                  option.label,
                );
              }),
            ),
          ),
        );
      });

      const label = busy ? "Sending\u2026" : sendable.label;
      const footer = quick ? [] : [
        ui?.Button
          ? h(
              ui.Button,
              {
                key: "send",
                variant: "prominent",
                size: "sm",
                disabled: !ready || busy,
                onClick: () => send(),
                "data-testid": "causeway-choice-send",
              },
              label,
            )
          : h(
              "button",
              {
                key: "send",
                type: "button",
                disabled: !ready || busy || undefined,
                onClick: () => send(),
                "data-testid": "causeway-choice-send",
                style: {
                  ...PROMINENT,
                  font: "inherit",
                  opacity: ready && !busy ? undefined : 0.4,
                  cursor: ready && !busy ? "pointer" : "default",
                },
              },
              label,
            ),
      ];
      if (quick)
        footer.push(
          h(
            "span",
            {
              key: "ways",
              style: { fontSize: "0.75rem", color: "var(--text-metadata)" },
            },
            busy ? "Sending\u2026" : "Everyone here sees the answer.",
          ),
        );
      else if (ready)
        footer.push(
          h(
            "button",
            {
              key: "clear",
              type: "button",
              onClick: clear,
              "data-testid": "causeway-choice-clear",
              style: { ...QUIET, borderColor: "transparent", font: "inherit" },
            },
            "Clear",
          ),
        );
      else
        footer.push(
          h(
            "span",
            {
              key: "open",
              style: {
                fontSize: "0.75rem",
                color: "var(--text-metadata)",
              },
            },
            `Answer ${open} to send`,
          ),
        );
      footer.push(
        h(
          "button",
          {
            key: "dismiss",
            type: "button",
            disabled: busy || undefined,
            onClick: () => send(null),
            "data-testid": "causeway-choice-dismiss",
            style: { ...QUIET, borderColor: "transparent", font: "inherit", marginLeft: "auto" },
          },
          "Dismiss",
        ),
      );
      children.push(
        h(
          "div",
          {
            key: "footer",
            style: {
              display: "flex",
              gap: "var(--space-2)",
              alignItems: "center",
              flexWrap: "wrap",
              padding: "var(--space-3) var(--space-4)",
              borderTop: "1px solid var(--border)",
              marginTop: "var(--space-3)",
            },
          },
          ...footer,
        ),
      );
    }

    if (note)
      children.push(
        h(
          "p",
          {
            key: "note",
            role: "status",
            style: {
              margin: 0,
              padding: "0 var(--space-4) var(--space-3)",
              color: "var(--text-metadata)",
              fontSize: "0.8125rem",
            },
          },
          note,
        ),
      );

    return h(
      "div",
      {
        className: "ui-card",
        "data-causeway-choices": card.id,
        style: {
          display: "grid",
          maxWidth: "36rem",
          overflow: "hidden",
          opacity: settled ? 0.62 : undefined,
        },
      },
      children,
    );
  }

  function Card({ card, message: asked, place = "thread", answered }) {
    if (card.request) return h(Approval, { card });
    const question = asQuestion(card);
    if (question)
      return h(Choices, {
        card: question,
        storeKey: choiceKey(asked, question),
        message: asked,
        place,
        answered,
      });
    const children = [
      h(
        "div",
        {
          key: "head",
          style: { display: "flex", gap: "var(--space-2)", alignItems: "baseline" },
        },
        h(
          "span",
          {
            key: "mark",
            "aria-hidden": "true",
            style: { color: TONE[card.tone] ?? TONE.info },
          },
          MARK[card.tone] ?? "",
        ),
        h("h3", { key: "title", style: { margin: 0 } }, card.title),
      ),
      ...card.rows.map((row, index) => ROW(row, index)),
    ];
    return h(
      "div",
      {
        className: "ui-card",
        style: {
          display: "grid",
          gap: "var(--space-2)",
          padding: "var(--space-panel-inset)",
          maxWidth: "36rem",
        },
      },
      children,
    );
  }

  return function CausewayCard({ message }) {
    const content = String(message?.content ?? "");
    const data = message?.messageData;
    // Buzz's Charts plugin may start after this message is on screen.
    if (codeBlocks && React.useSyncExternalStore)
      React.useSyncExternalStore(codeBlocks.subscribe, codeBlocks.snapshot);
    const asked = React.useMemo(() => questionIn({ messageData: data }), [data]);
    const drawn = React.useMemo(
      () => (asked ? [] : drawnSegments(parseCards(content))),
      [content, asked],
    );
    if (asked) {
      const above = proseOf(content, asked);
      return h(
        "div",
        { style: STACK },
        above ? prose(above, "text") : null,
        h(Card, {
          key: "card",
          card: asked.card,
          message,
          place: asked.place,
          answered: asked.answered,
        }),
      );
    }
    if (!drawn.some((segment) => segment.kind === "card"))
      return h("p", { style: { margin: 0, whiteSpace: "pre-wrap" } }, content);
    return h(
      "div",
      { style: STACK },
      drawn.map((segment, index) =>
        segment.kind === "card"
          ? h(Card, {
              key: `card-${index}`,
              card: segment.card,
              message,
            })
          : prose(segment.text, `text-${index}`),
      ),
    );
  };
}

/** The sidebar card that lists questions waiting for this person. */
export function waitingCard(React, waiting) {
  const h = React.createElement;
  return function WaitingQuestions({ Row }) {
    const rows = React.useSyncExternalStore(waiting.subscribe, waiting.snapshot);
    if (!rows.length)
      return h(
        "p",
        { style: { margin: 0, color: "var(--text-metadata)", fontSize: "0.8125rem" } },
        "Nothing is waiting for you.",
      );
    return h(
      React.Fragment,
      null,
      rows.map((row) =>
        h(Row, { key: row.id, label: row.title, destination: waiting.target(row) }),
      ),
    );
  };
}

function views(React, ui, projects) {
  const h = React.createElement;
  const field = (label, description, child) =>
    ui?.Field
      ? h(ui.Field, { label, description }, child)
      : h("label", { style: { display: "grid", gap: "var(--space-2)" } }, label, child);
  const input = (value, onChange, disabled, placeholder) =>
    ui?.Input
      ? h(ui.Input, { value, onValueChange: onChange, disabled, placeholder })
      : h("input", {
          value,
          disabled,
          placeholder,
          onChange: (event) => onChange(event.target.value),
        });
  const select = (value, options, onChange, disabled) =>
    h(
      "select",
      {
        value,
        disabled,
        onChange: (event) => onChange(event.target.value),
        style: { width: "100%" },
      },
      options.map((option) =>
        h("option", { key: option.value, value: option.value }, option.label),
      ),
    );

  function useProjects() {
    const [listed, setListed] = React.useState();
    React.useEffect(() => {
      let live = true;
      projects().then((found) => live && setListed(found));
      return () => {
        live = false;
      };
    }, []);
    return listed;
  }

  function ProjectField({ value, onChange, disabled }) {
    const listed = useProjects();
    const [other, setOther] = React.useState(false);
    const known = listed?.some((p) => p.path === value);
    const typed = !listed?.length || other || (!!value && !known);
    const folder = field(
      "Folder",
      "An absolute path, or ~/ for your home folder. A folder that is not a Causeway agent is not listed under Agents.",
      input(value, onChange, disabled, "~/github/my-project"),
    );
    if (!listed?.length) return folder;
    return h(
      React.Fragment,
      null,
      field(
        "Causeway agent",
        "The Causeway agent this runs as: its folder and its memory. Make one under Agents in the sidebar.",
        select(
          typed ? OTHER : value,
          [
            ...(value || typed ? [] : [{ value: "", label: "Choose an agent…" }]),
            ...listed.map((p) => ({ value: p.path, label: p.name })),
            { value: OTHER, label: "Another folder…" },
          ],
          (picked) => {
            setOther(picked === OTHER);
            onChange(picked === OTHER ? "" : picked);
          },
          disabled,
        ),
      ),
      typed ? folder : null,
    );
  }

  const instructionsField = (value, onChange, disabled) =>
    field(
      "Instructions",
      "Added to Causeway's own instructions for this agent.",
      h("textarea", {
        value,
        disabled,
        rows: 5,
        style: { width: "100%" },
        onChange: (event) => onChange(event.target.value),
      }),
    );

  function Create({ config: raw, onChange, disabled }) {
    const current = config(raw);
    return h(
      "div",
      { style: { display: "grid", gap: "var(--space-2)" } },
      h(ProjectField, {
        value: current.workspace,
        disabled,
        onChange: (workspace) => onChange({ ...current, workspace }),
      }),
      instructionsField(current.instructions, (instructions) =>
        onChange({ ...current, instructions }), disabled),
    );
  }

  function Settings({ agent, save }) {
    const saved = config(agent.config);
    const [draft, setDraft] = React.useState(saved);
    const [saving, setSaving] = React.useState(false);
    const [error, setError] = React.useState("");
    const changed = JSON.stringify(draft) !== JSON.stringify(saved);
    const valid =
      validWorkspace(draft.workspace) &&
      (!draft.dashboard || validDashboard(draft.dashboard));
    const submit = async (event) => {
      event.preventDefault();
      setSaving(true);
      setError("");
      try {
        await save({ ...draft, workspace: draft.workspace.trim() });
      } catch (reason) {
        setError(message(reason));
      } finally {
        setSaving(false);
      }
    };
    const button = { type: "submit", disabled: !changed || !valid || saving };
    return h(
      "form",
      { onSubmit: submit, style: { display: "grid", gap: "var(--space-2)" } },
      error ? h("p", { role: "alert" }, error) : null,
      h(ProjectField, {
        value: draft.workspace,
        onChange: (workspace) => setDraft({ ...draft, workspace }),
      }),
      field(
        "Conversations",
        null,
        select(
          draft.scope,
          [
            { value: "thread", label: "One conversation per thread" },
            { value: "channel", label: "One conversation per channel" },
          ],
          (scope) => setDraft({ ...draft, scope }),
        ),
      ),
      field(
        "Dashboard address",
        "Where Causeway's dashboard is served. An approval card's Approve button opens exactly this address, and nothing else. Leave it empty to use the address Causeway reports.",
        input(
          draft.dashboard ?? "",
          (dashboard) => setDraft({ ...draft, dashboard }),
          false,
          "http://127.0.0.1:18089",
        ),
      ),
      instructionsField(draft.instructions, (instructions) =>
        setDraft({ ...draft, instructions })),
      ui?.Button
        ? h(ui.Button, { ...button, variant: "prominent", loading: saving }, "Save")
        : h("button", button, "Save"),
    );
  }

  return { Create, Settings };
}

export function apply(ctx) {
  const { agents, host } = ctx;
  const service = (name) => ctx.reflect?.get?.(name);
  const runtime = new Runtime(host, agents.harness, globalThis.localStorage);
  ctx.effect(() => () => runtime.dispose());
  const ui = service("ui");
  runtime.notices = service("notices");
  runtime.relay = service("relay");
  const rows = service("sidebarRows");
  if (rows?.prefixes === true)
    rows.register({
      version: 1,
      id: "persistent-channel-prefix",
      prefix: (row) =>
        row.kind === "team" && permanentFocusArea(row.channel)
          ? { icon: "⚓", label: "Permanent channel" }
          : undefined,
    });
  // Read rather than injected: a host without one of these must still get agents, and
  // one with it gets the cards, the waiting list or the count. All of it is drawing and
  // reading, so it runs where `causeway-acp` cannot.
  const conversation = service("conversation");
  if (conversation?.registerMessage)
    conversation.registerMessage({
      id: "causeway-card",
      title: "Causeway card",
      matches: (message) =>
        !!questionIn(message) || parseCards(message?.content).cards.length > 0,
      component: cardMessage(
        ctx.react,
        runtime,
        ui,
        conversation.ui?.Markdown,
        conversation.codeBlocks,
      ),
    });
  if (runtime.relay?.subscribe) {
    const waiting = new Waiting(runtime.relay, (card, key) => runtime.choiceSaved(card, key));
    runtime.onAnswer = () => waiting.refresh();
    ctx.effect(() => () => waiting.dispose());
    service("sidebarSections")?.registerCard?.({
      id: "causeway-questions",
      title: "Waiting for you",
      component: waitingCard(ctx.react, waiting),
    });
    service("notifications")?.dockBadge?.({
      id: "causeway-questions",
      count: waiting.count,
      subscribe: waiting.subscribe,
    });
  }
  // Only the desktop app can start `causeway-acp`.
  if (!host.spawn || !host.resolveDirectory) return;
  runtime.questions = new Questions(
    agents,
    globalThis.localStorage,
    runtime.relay,
    (item) => runtime.typedAnswer(item),
  );
  ctx.effect(() => () => runtime.questions.dispose());
  agents.addTool?.(askTool(runtime.questions));
  // Optional: read rather than injected, so an app without the workspaces
  // service keeps running agents and simply files nothing.
  const workspaces = service("workspaces");
  if (workspaces?.ensure && workspaces?.file) {
    const filer = new OutcomeFiler(
      host,
      workspaces,
      () => agents.snapshot?.()?.agents ?? [],
      globalThis.localStorage,
      runtime.relay,
      runtime.notices,
    );
    ctx.effect(() => () => filer.dispose());
    filer.start();
  } else {
    try {
      globalThis.localStorage?.setItem(
        FILED_STATUS,
        JSON.stringify({ at: new Date().toISOString(), tick: "this Buzz has no workspaces service" }),
      );
    } catch {
      // Diagnostics only.
    }
  }
  const { Create, Settings } = views(ctx.react, ui, projectLister(host));
  agents.register({
    id: TYPE_ID,
    title: "Causeway",
    description:
      "Causeway on this computer: memory, routing and clearance across sessions. Each conversation it is in is one continuing Causeway session.",
    defaults: () => ({ config: DEFAULT_CONFIG }),
    summary: (agent) => {
      const { workspace } = config(agent.config);
      return workspace ? `Causeway · ${workspace.split("/").pop()}` : "Causeway";
    },
    Create,
    tabs: [
      {
        id: "settings",
        title: "Settings",
        role: "settings",
        component: Settings,
      },
    ],
    run: (delivery) => runtime.run(delivery),
    retire: (key) => runtime.retire(key),
    timeoutMs: TURN_MS,
  });
}
