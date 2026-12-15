import { COUNTRIES, countryMatches, countryName, flagEmoji, normalizeCountryCodes } from "../countries.ts";
import { LANGUAGES, languageName, matchLanguage } from "../languages.ts";
import { detectSourceLanguage } from "../detect.ts";
import { endonym, isRtl, t, translateError, translateSystem, uiLanguage, type MessageKey } from "../i18n.ts";
import { createMyMemoryTranslator, DEFAULT_TRANSLATE_EMAIL, shouldClientTranslate, translationLanguage } from "../mymemory.ts";
import { translateVisitorText } from "../visitor-translate.ts";
import {
  MESSAGE_MAX,
  NOTE_MAX,
  QUESTION_COOLDOWN_MS,
  REPORT_REASONS,
  type ClientMessage,
  type ServerMessage,
} from "../protocol.ts";

const COUNTRY_KEY = "afar.country";
const PREFERRED_KEY = "afar.preferredCountries";
const THEME_KEY = "afar.theme";
const LANGUAGE_KEY = "afar.language";

type Phase = "landing" | "searching" | "chat" | "ended";
type ThemeChoice = "system" | "light" | "dark";
type EndReason = "partner" | "you" | "report";

interface ChatLine {
  from: "you" | "stranger" | "system" | "icebreaker";
  text: string;
  safety?: boolean;
  label?: string;
  translatedText?: string;
  sourceLanguage?: string;
  targetLanguage?: string;
  showOriginal?: boolean;
  translating?: boolean;
  node?: HTMLElement;
}

interface ChatUi {
  root: HTMLElement;
  status: HTMLElement;
  messages: HTMLElement;
  typing: HTMLElement;
  reportBtn: HTMLButtonElement;
  skipBtn: HTMLButtonElement;
  changeBtn: HTMLButtonElement;
  themeBtn: HTMLButtonElement;
  input: HTMLInputElement;
  sendBtn: HTMLButtonElement;
  counter: HTMLElement;
  sureHint: HTMLElement;
  questionBtn: HTMLButtonElement;
  translateBtn: HTMLButtonElement;
}

const found = document.querySelector<HTMLElement>("#app");
if (!found) throw new Error("Missing #app");
const view: HTMLElement = found;

let phase: Phase = "landing";
let selected = loadCountry();
let preferred = loadPreferred();
let selectedLanguage = loadLanguage();
let autoTranslate = true;
let clientTranslateMode: boolean | null = null;
let chatEpoch = 0;
function readTranslateEmail(): string {
  const meta = document.querySelector("meta[name=\"afar-translate-email\"]")?.getAttribute("content")?.trim() ?? "";
  if (meta.includes("@") && !meta.includes("__AFAR")) return meta;
  return DEFAULT_TRANSLATE_EMAIL;
}

let translateEmail = readTranslateEmail();
let translateSession = "";
const browserTranslator = createMyMemoryTranslator({ contactEmail: () => translateEmail });
let safetyShown = false;
let partnerLanguage = "";
let questionCooldown = false;
let questionTimer = 0;
let theme = loadTheme();
let countryLabel = "";
let endReason: EndReason | null = null;
let lines: ChatLine[] = [];
let partnerTyping = false;
let skipArmed = false;
let skipTimer = 0;
let reportSent = false;
let canReport = false;
let onlineCount: number | null = null;
let banned = false;
let ws: WebSocket | null = null;
let reconnectTimer = 0;
let attempt = 0;
let pending: ClientMessage | null = null;
let typing = false;
let typingStop = 0;
let typingPulse = 0;
let lastSent = "";
let chat: ChatUi | null = null;
let onlineEl: HTMLElement | null = null;
let countryButton: HTMLButtonElement | null = null;
let countryOpen = false;
let preferredOpen = false;
let countryWrap: HTMLElement | null = null;
let preferredWrap: HTMLElement | null = null;
let closeCountryPanel: (focus?: boolean) => void = () => {};
let closePreferredPanel = () => {};
let reportOpen = false;
let reportBackdrop: HTMLElement | null = null;
let landingNote = "";

function phrase(key: MessageKey, vars?: Record<string, string | number>): string {
  return t(selectedLanguage, key, vars);
}

function applyDocumentLanguage() {
  const lang = uiLanguage(selectedLanguage);
  document.documentElement.lang = lang;
  document.documentElement.dir = isRtl(selectedLanguage) ? "rtl" : "ltr";
}

function connectedSentence(): string {
  const other = partnerLanguage && partnerLanguage !== selectedLanguage ? endonym(partnerLanguage) : "";
  if (other) return phrase("connectedFrom", { country: countryLabel, language: other });
  return phrase("connected", { country: countryLabel });
}

applyDocumentLanguage();
applyTheme(theme);
document.addEventListener("click", (event) => {
  if (!(event.target instanceof Node)) return;
  if (countryOpen && countryWrap && !countryWrap.contains(event.target)) closeCountryPanel();
  if (preferredOpen && preferredWrap && !preferredWrap.contains(event.target)) closePreferredPanel();
});
showLanding();
connectSocket();

function loadCountry(): string | null {
  const saved = storageGet(COUNTRY_KEY);
  if (saved && COUNTRIES.some((country) => country.code === saved)) return saved;
  return null;
}

function loadPreferred(): string[] {
  const saved = storageGet(PREFERRED_KEY);
  if (!saved) return [];
  try {
    return normalizeCountryCodes(JSON.parse(saved));
  } catch {
    return [];
  }
}

function savePreferred(codes: string[]) {
  storageSet(PREFERRED_KEY, JSON.stringify(codes));
}

function loadLanguage(): string {
  const saved = matchLanguage(storageGet(LANGUAGE_KEY));
  if (saved) return saved;
  const tags = navigator.languages?.length ? navigator.languages : [navigator.language];
  for (const tag of tags) {
    const code = matchLanguage(tag);
    if (code) return code;
  }
  return "en";
}

function buildLanguageField(): HTMLElement {
  const field = el("div", "field");
  const label = el("label", "field-label");
  label.htmlFor = "language";
  label.textContent = phrase("yourLanguage");
  const select = document.createElement("select");
  select.id = "language";
  select.className = "language";
  select.dataset.testid = "language";
  for (const language of LANGUAGES) {
    const option = document.createElement("option");
    option.value = language.code;
    option.textContent = endonym(language.code);
    option.selected = language.code === selectedLanguage;
    select.append(option);
  }
  select.addEventListener("change", () => {
    selectedLanguage = matchLanguage(select.value) ?? "en";
    storageSet(LANGUAGE_KEY, selectedLanguage);
    applyDocumentLanguage();
    if (phase === "landing") showLanding();
    else updateChrome();
  });
  const hint = el("p", "hint");
  hint.textContent = phrase("languageHint");
  field.append(label, select, hint);
  return field;
}

function loadTheme(): ThemeChoice {
  const saved = storageGet(THEME_KEY);
  if (saved === "light" || saved === "dark" || saved === "system") return saved;
  return "system";
}

function storageGet(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function storageSet(key: string, value: string) {
  try {
    localStorage.setItem(key, value);
  } catch {
    /* private mode */
  }
}

function resolvedTheme(): "light" | "dark" {
  if (theme === "light" || theme === "dark") return theme;
  return window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
}

function applyTheme(next: ThemeChoice) {
  theme = next;
  storageSet(THEME_KEY, next);
  if (next === "system") delete document.documentElement.dataset.theme;
  else document.documentElement.dataset.theme = next;
  paintThemeButtons();
}

function paintThemeButtons() {
  const other = resolvedTheme() === "dark" ? "light" : "dark";
  for (const button of Array.from(document.querySelectorAll<HTMLButtonElement>("[data-theme-toggle]"))) {
    const label = other === "dark" ? phrase("themeDark") : phrase("themeLight");
    button.textContent = label;
    button.setAttribute("aria-label", phrase("switchTheme", { theme: label }));
  }
}

function cycleTheme() {
  applyTheme(resolvedTheme() === "dark" ? "light" : "dark");
}

function showLanding() {
  chatEpoch += 1;
  safetyShown = false;
  phase = "landing";
  chat = null;
  partnerLanguage = "";
  resetQuestionCooldown();
  closeReport();
  view.replaceChildren(buildLanding());
  paintThemeButtons();
}

function buildLanding(): HTMLElement {
  const main = el("main", "landing");
  const card = el("div", "card");
  const title = el("h1", "wordmark");
  title.textContent = "Afar";
  const lede = el("p", "lede");
  lede.textContent = phrase("lede");
  const label = el("label", "field-label");
  label.htmlFor = "country-button";
  label.textContent = phrase("yourCountry");
  const combo = buildCountryCombo();
  const hint = el("p", "hint");
  hint.textContent = phrase("countryHint");
  const chatWith = buildPreferredPicker();
  const languageField = buildLanguageField();
  const start = button(phrase("start"), "btn primary");
  start.dataset.testid = "start";
  start.disabled = selected === null;
  start.addEventListener("click", () => {
    if (!selected) return;
    start.disabled = true;
    begin(selected);
  });
  const safety = el("p", "hint safety-note");
  safety.dataset.testid = "safety-note";
  safety.textContent = phrase("safety");
  const guidelines = el("p", "guidelines");
  guidelines.dataset.testid = "guidelines";
  guidelines.textContent = phrase("guidelines");
  const note = el("p", "hint");
  note.dataset.testid = "landing-note";
  note.textContent = landingNote;
  note.hidden = landingNote.length === 0;
  landingNote = "";
  const footer = el("div", "footer-row");
  onlineEl = el("p", "online");
  onlineEl.dataset.testid = "online";
  onlineEl.textContent = onlineCount === null ? "" : phrase("online", { count: onlineCount });
  const themeBtn = button(phrase("theme"), "btn ghost");
  themeBtn.dataset.themeToggle = "true";
  themeBtn.dataset.testid = "theme";
  themeBtn.addEventListener("click", cycleTheme);
  footer.append(onlineEl, themeBtn);
  card.append(title, lede, label, combo, hint, languageField, chatWith, start, safety, guidelines, note, footer);
  main.append(card);
  return main;
}

function buildCountryCombo(): HTMLElement {
  const wrap = el("div", "combo");
  countryWrap = wrap;
  countryButton = button("", "country-trigger");
  countryButton.id = "country-button";
  countryButton.dataset.testid = "country-button";
  countryButton.setAttribute("aria-haspopup", "listbox");
  countryButton.setAttribute("aria-expanded", "false");
  paintCountryButton();
  const panel = el("div", "country-panel");
  panel.hidden = true;
  const search = document.createElement("input");
  search.className = "search-input";
  search.type = "search";
  search.placeholder = phrase("searchCountries");
  search.setAttribute("aria-label", phrase("searchCountriesAria"));
  search.autocomplete = "off";
  search.dataset.testid = "country-search";
  const list = el("ul", "country-list");
  list.id = "country-list";
  list.setAttribute("role", "listbox");
  panel.append(search, list);
  let highlight = 0;

  const renderList = () => {
    list.replaceChildren();
    const query = search.value;
    const options: { code: string; name: string }[] = [];
    for (const country of COUNTRIES) {
      if (countryMatches(country, query)) options.push(country);
    }
    if (options.length === 0) {
      const empty = el("li", "quiet");
      empty.textContent = phrase("noMatches");
      list.append(empty);
      return;
    }
    highlight = Math.min(highlight, options.length - 1);
    options.forEach((option, index) => {
      const item = document.createElement("li");
      const choice = button("", "country-option");
      choice.type = "button";
      choice.setAttribute("role", "option");
      choice.dataset.code = option.code;
      choice.dataset.testid = "country-option";
      choice.setAttribute("aria-selected", option.code === selected ? "true" : "false");
      choice.classList.toggle("is-active", index === highlight);
      const flag = el("span", "flag");
      flag.textContent = flagEmoji(option.code);
      flag.setAttribute("aria-hidden", "true");
      const name = el("span", "");
      name.textContent = option.name;
      choice.append(flag, name);
      choice.addEventListener("click", () => {
        chooseCountry(option.code);
        closeCountryPanel();
      });
      item.append(choice);
      list.append(item);
    });
  };

  const openCountry = () => {
    closePreferredPanel();
    countryOpen = true;
    panel.hidden = false;
    countryButton?.setAttribute("aria-expanded", "true");
    highlight = 0;
    search.value = "";
    renderList();
    search.focus();
  };

  closeCountryPanel = (focus = true) => {
    countryOpen = false;
    panel.hidden = true;
    countryButton?.setAttribute("aria-expanded", "false");
    if (focus) countryButton?.focus();
  };

  countryButton.addEventListener("click", () => {
    if (countryOpen) closeCountryPanel();
    else openCountry();
  });
  search.addEventListener("input", () => {
    highlight = 0;
    renderList();
  });
  search.addEventListener("keydown", (event) => {
    const options = Array.from(list.querySelectorAll<HTMLButtonElement>(".country-option"));
    if (event.key === "ArrowDown") {
      event.preventDefault();
      highlight = Math.min(options.length - 1, highlight + 1);
      renderList();
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      highlight = Math.max(0, highlight - 1);
      renderList();
    } else if (event.key === "Enter") {
      event.preventDefault();
      const code = options[highlight]?.dataset.code;
      if (code) {
        chooseCountry(code);
        closeCountryPanel();
      }
    } else if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      closeCountryPanel();
    }
  });
  wrap.append(countryButton, panel);
  return wrap;
}

function paintCountryButton() {
  if (!countryButton) return;
  countryButton.replaceChildren();
  const name = el("span", "name");
  const flag = el("span", "flag");
  flag.textContent = selected ? flagEmoji(selected) : "🌐";
  flag.setAttribute("aria-hidden", "true");
  const text = el("span", "");
  text.textContent = selected ? countryName(selected) : phrase("chooseCountry");
  name.append(flag, text);
  const caret = el("span", "caret");
  caret.textContent = "▾";
  caret.setAttribute("aria-hidden", "true");
  countryButton.append(name, caret);
}

function chooseCountry(code: string) {
  selected = code;
  storageSet(COUNTRY_KEY, code);
  paintCountryButton();
  const start = document.querySelector<HTMLButtonElement>("[data-testid=start]");
  if (start) start.disabled = false;
}

function buildPreferredPicker(): HTMLElement {
  const field = el("div", "field");
  const label = el("label", "field-label");
  label.htmlFor = "preferred-search";
  label.textContent = phrase("chatWith");
  const intro = el("p", "hint field-hint");
  intro.id = "preferred-intro";
  intro.textContent = phrase("chatWithIntro");

  const wrap = el("div", "pref");
  preferredWrap = wrap;
  const chips = el("div", "chips");
  chips.dataset.testid = "preferred-chips";

  const row = el("div", "pref-row");
  const search = document.createElement("input");
  search.className = "search-input";
  search.id = "preferred-search";
  search.type = "search";
  search.placeholder = phrase("addCountry");
  search.setAttribute("aria-label", phrase("addCountryAria"));
  search.setAttribute("aria-describedby", "preferred-intro");
  search.setAttribute("aria-controls", "preferred-list");
  search.setAttribute("aria-expanded", "false");
  search.autocomplete = "off";
  search.dataset.testid = "preferred-search";

  const clearBtn = button("Anywhere", "btn ghost pref-clear");
  clearBtn.dataset.testid = "preferred-clear";

  const panel = el("div", "country-panel");
  panel.hidden = true;
  const list = el("ul", "country-list");
  list.id = "preferred-list";
  list.setAttribute("role", "listbox");
  list.setAttribute("aria-multiselectable", "true");
  list.setAttribute("aria-label", phrase("preferredListAria"));
  panel.append(list);

  let highlight = 0;

  const paint = () => {
    chips.replaceChildren();
    const anywhere = preferred.length === 0;
    clearBtn.textContent = anywhere ? phrase("anywhere") : phrase("clear");
    clearBtn.setAttribute("aria-pressed", anywhere ? "true" : "false");
    clearBtn.setAttribute(
      "aria-label",
      anywhere ? phrase("anywhereAll") : phrase("clear"),
    );
    if (anywhere) {
      const chip = el("span", "chip anywhere");
      chip.dataset.testid = "preferred-anywhere-chip";
      const flag = el("span", "flag");
      flag.textContent = "🌐";
      flag.setAttribute("aria-hidden", "true");
      const text = el("span", "");
      text.textContent = phrase("anywhereAll");
      chip.append(flag, text);
      chips.append(chip);
      return;
    }
    for (const code of preferred) {
      const chip = el("span", "chip");
      chip.dataset.testid = "preferred-chip";
      chip.dataset.code = code;
      const flag = el("span", "flag");
      flag.textContent = flagEmoji(code);
      flag.setAttribute("aria-hidden", "true");
      const text = el("span", "");
      text.textContent = countryName(code);
      const remove = button("×", "chip-remove");
      remove.dataset.testid = "preferred-remove";
      remove.setAttribute("aria-label", phrase("removeCountry", { name: countryName(code) }));
      remove.addEventListener("click", () => {
        preferred = preferred.filter((item) => item !== code);
        savePreferred(preferred);
        paint();
        if (preferredOpen) renderList();
      });
      chip.append(flag, text, remove);
      chips.append(chip);
    }
  };

  const renderList = () => {
    list.replaceChildren();
    const query = search.value;
    const options: { code: string; name: string }[] = [];
    for (const country of COUNTRIES) {
      if (countryMatches(country, query)) options.push(country);
    }
    const rows: HTMLButtonElement[] = [];
    if (!query.trim()) {
      const choice = button(phrase("anywhereAll"), "country-option");
      choice.dataset.testid = "preferred-anywhere-option";
      choice.setAttribute("role", "option");
      choice.setAttribute("aria-selected", preferred.length === 0 ? "true" : "false");
      choice.addEventListener("click", () => {
        preferred = [];
        savePreferred(preferred);
        paint();
        renderList();
        search.focus();
      });
      rows.push(choice);
    }
    if (options.length === 0 && query.trim()) {
      const empty = el("li", "quiet");
      empty.textContent = phrase("noMatches");
      list.append(empty);
      return;
    }
    for (const option of options) {
      const choice = button("", "country-option");
      choice.setAttribute("role", "option");
      choice.dataset.code = option.code;
      choice.dataset.testid = "preferred-option";
      const chosen = preferred.includes(option.code);
      choice.setAttribute("aria-selected", chosen ? "true" : "false");
      const flag = el("span", "flag");
      flag.textContent = flagEmoji(option.code);
      flag.setAttribute("aria-hidden", "true");
      const name = el("span", "");
      name.textContent = option.name;
      choice.append(flag, name);
      if (chosen) {
        const mark = el("span", "check");
        mark.textContent = "✓";
        mark.setAttribute("aria-hidden", "true");
        choice.append(mark);
      }
      choice.addEventListener("click", () => {
        preferred = chosen ? preferred.filter((code) => code !== option.code) : [...preferred, option.code];
        savePreferred(preferred);
        paint();
        renderList();
        search.focus();
      });
      rows.push(choice);
    }
    highlight = Math.min(highlight, Math.max(0, rows.length - 1));
    rows.forEach((choice, index) => {
      choice.classList.toggle("is-active", index === highlight);
      const item = document.createElement("li");
      item.append(choice);
      list.append(item);
    });
  };

  const openPanel = () => {
    closeCountryPanel(false);
    preferredOpen = true;
    panel.hidden = false;
    search.setAttribute("aria-expanded", "true");
    renderList();
  };

  closePreferredPanel = () => {
    preferredOpen = false;
    panel.hidden = true;
    search.setAttribute("aria-expanded", "false");
    search.value = "";
  };

  clearBtn.addEventListener("click", () => {
    preferred = [];
    savePreferred(preferred);
    paint();
    closePreferredPanel();
  });
  search.addEventListener("focus", () => {
    highlight = 0;
    openPanel();
  });
  search.addEventListener("input", () => {
    highlight = 0;
    openPanel();
  });
  search.addEventListener("keydown", (event) => {
    if (event.key === "ArrowDown" || event.key === "ArrowUp" || event.key === "Enter") {
      if (!preferredOpen) openPanel();
    }
    const optionButtons = Array.from(list.querySelectorAll<HTMLButtonElement>(".country-option"));
    if (event.key === "ArrowDown") {
      event.preventDefault();
      highlight = Math.min(optionButtons.length - 1, highlight + 1);
      renderList();
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      highlight = Math.max(0, highlight - 1);
      renderList();
    } else if (event.key === "Enter") {
      event.preventDefault();
      optionButtons[highlight]?.click();
    } else if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      closePreferredPanel();
    } else if (event.key === "Backspace" && search.value === "" && preferred.length > 0) {
      preferred = preferred.slice(0, -1);
      savePreferred(preferred);
      paint();
      if (preferredOpen) renderList();
    }
  });

  row.append(search, clearBtn);
  wrap.append(chips, row, panel);
  const hint = el("p", "hint");
  hint.textContent = phrase("preferredHint");
  field.append(label, intro, wrap, hint);
  paint();
  return field;
}

function begin(country: string) {
  if (banned) return;
  storageSet(COUNTRY_KEY, country);
  savePreferred(preferred);
  closeCountryPanel();
  closePreferredPanel();
  phase = "searching";
  chatEpoch += 1;
  lines = [];
  reportSent = false;
  canReport = false;
  ensureChat();
  updateChrome();
  send({ type: "join", country, preferredCountries: preferred, language: selectedLanguage, autoTranslate });
}

function ensureChat() {
  if (chat) return;
  chat = buildChat();
  view.replaceChildren(chat.root);
  for (const line of lines) {
    const node = renderLine(line);
    line.node = node;
    chat.messages.append(node);
  }
  paintThemeButtons();
}

function buildChat(): ChatUi {
  const root = el("section", "chat");
  const column = el("div", "chat-column");
  const top = el("header", "topbar");
  const logo = el("p", "logo");
  logo.textContent = "Afar";
  const statusBlock = el("div", "status-block");
  const statusLine = el("div", "status-line");
  const status = el("p", "status");
  status.dataset.testid = "status";
  status.setAttribute("aria-live", "polite");
  const translateBtn = button(phrase("translateOn"), "btn ghost translate-toggle");
  translateBtn.dataset.testid = "auto-translate";
  translateBtn.hidden = true;
  translateBtn.addEventListener("click", onToggleTranslate);
  const changeBtn = button(phrase("changeCountries"), "linkish");
  changeBtn.dataset.testid = "change-country";
  changeBtn.addEventListener("click", () => {
    send({ type: "leave" });
    showLanding();
  });
  statusLine.append(status, translateBtn);
  statusBlock.append(statusLine, changeBtn);
  const actions = el("div", "actions");
  const themeBtn = button(phrase("theme"), "btn ghost");
  themeBtn.dataset.themeToggle = "true";
  themeBtn.addEventListener("click", cycleTheme);
  const reportBtn = button(phrase("report"), "btn ghost");
  reportBtn.dataset.testid = "report";
  reportBtn.addEventListener("click", openReport);
  const skipBtn = button(phrase("skip"), "btn");
  skipBtn.dataset.testid = "skip";
  skipBtn.addEventListener("click", onSkipClick);
  actions.append(themeBtn, reportBtn, skipBtn);
  top.append(logo, statusBlock, actions);

  const messages = el("div", "messages");
  messages.dataset.testid = "messages";
  messages.setAttribute("aria-live", "polite");
  const typingLine = el("p", "typing");
  typingLine.dataset.testid = "typing";
  typingLine.setAttribute("aria-live", "polite");
  const sureHint = el("p", "sure-hint");
  sureHint.hidden = true;

  const composerWrap = el("div", "composer-wrap");
  const counter = el("p", "counter");
  const tools = el("div", "composer-tools");
  const questionBtn = button(phrase("newQuestion"), "btn ghost new-question");
  questionBtn.dataset.testid = "new-question";
  questionBtn.disabled = true;
  questionBtn.addEventListener("click", onNewQuestion);
  tools.append(questionBtn);
  const form = document.createElement("form");
  form.className = "composer";
  const input = document.createElement("input");
  input.type = "text";
  input.maxLength = MESSAGE_MAX;
  input.autocomplete = "off";
  input.enterKeyHint = "send";
  input.setAttribute("aria-label", phrase("messageAria"));
  input.dataset.testid = "message-input";
  const sendBtn = button(phrase("send"), "btn primary");
  sendBtn.dataset.testid = "send";
  sendBtn.type = "submit";
  form.append(input, sendBtn);
  composerWrap.append(tools, counter, form);
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    submitMessage(input, counter, sendBtn);
  });
  input.addEventListener("input", () => {
    paintCounter(input, counter);
    sendBtn.disabled = phase !== "chat" || input.value.trim().length === 0;
    if (input.value.length === 0) stopTyping();
    else onTypingActivity();
  });

  column.append(top, messages, typingLine, sureHint, composerWrap);
  root.append(column);
  return {
    root,
    status,
    messages,
    typing: typingLine,
    reportBtn,
    skipBtn,
    changeBtn,
    themeBtn,
    input,
    sendBtn,
    counter,
    sureHint,
    questionBtn,
    translateBtn,
  };
}

function submitMessage(input: HTMLInputElement, counter: HTMLElement, sendBtn: HTMLButtonElement) {
  const text = input.value.trim();
  if (!text || phase !== "chat") return;
  if ([...text].length > MESSAGE_MAX) return;
  lastSent = text;
  input.value = "";
  paintCounter(input, counter);
  sendBtn.disabled = true;
  stopTyping();
  addLine({ from: "you", text });
  send({ type: "message", text });
}

function paintCounter(input: HTMLInputElement, counter: HTMLElement) {
  const length = [...input.value].length;
  counter.textContent = length > 400 ? `${length}/${MESSAGE_MAX}` : "";
}

function onNewQuestion() {
  if (phase !== "chat" || questionCooldown) return;
  armQuestionCooldown();
  send({ type: "next_question" });
}

function onToggleTranslate() {
  if (phase !== "chat" || !partnerLanguage || partnerLanguage === selectedLanguage) return;
  autoTranslate = !autoTranslate;
  updateChrome();
  send({ type: "auto_translate", enabled: autoTranslate });
}

function armQuestionCooldown() {
  questionCooldown = true;
  window.clearTimeout(questionTimer);
  questionTimer = window.setTimeout(() => {
    questionCooldown = false;
    updateChrome();
  }, QUESTION_COOLDOWN_MS);
  updateChrome();
}

function resetQuestionCooldown() {
  questionCooldown = false;
  window.clearTimeout(questionTimer);
}

function onSkipClick() {
  if (phase === "ended") {
    send({ type: "next" });
    return;
  }
  if (phase !== "chat") return;
  if (!skipArmed) armSkip();
  else confirmSkip();
}

function armSkip() {
  skipArmed = true;
  window.clearTimeout(skipTimer);
  skipTimer = window.setTimeout(disarmSkip, 4000);
  updateChrome();
}

function disarmSkip() {
  skipArmed = false;
  window.clearTimeout(skipTimer);
  updateChrome();
}

function confirmSkip() {
  disarmSkip();
  stopTyping();
  send({ type: "skip" });
}

function updateChrome() {
  if (!chat) return;
  chat.status.textContent = headerText();
  document.title = phase === "landing" ? "Afar" : `${headerText()} · Afar`;
  chat.changeBtn.hidden = phase === "chat";
  chat.reportBtn.hidden = !(canReport && !reportSent && (phase === "chat" || phase === "ended"));
  chat.skipBtn.hidden = phase === "searching";
  chat.skipBtn.textContent = phase === "ended" ? phrase("next") : skipArmed ? phrase("sure") : phrase("skip");
  chat.skipBtn.classList.toggle("armed", skipArmed && phase === "chat");
  chat.skipBtn.setAttribute("aria-label", phase === "ended" ? phrase("nextAria") : skipArmed ? phrase("sureSkipAria") : phrase("skipAria"));
  chat.sureHint.hidden = !(skipArmed && phase === "chat");
  chat.sureHint.textContent = phrase("clickAgain");
  chat.input.disabled = phase !== "chat";
  chat.input.placeholder = phase === "chat" ? phrase("writeMessage") : phase === "ended" ? phrase("chatEnded") : phrase("looking");
  chat.sendBtn.disabled = phase !== "chat" || chat.input.value.trim().length === 0;
  chat.questionBtn.disabled = phase !== "chat" || questionCooldown;
  const differentLanguage = phase === "chat" && partnerLanguage !== "" && partnerLanguage !== selectedLanguage;
  chat.translateBtn.hidden = !differentLanguage;
  chat.translateBtn.classList.toggle("translate-on", differentLanguage && autoTranslate);
  chat.translateBtn.textContent = autoTranslate ? phrase("translateOn") : phrase("translateOff");
  chat.translateBtn.setAttribute("aria-pressed", autoTranslate ? "true" : "false");
  chat.translateBtn.setAttribute("aria-label", autoTranslate ? phrase("translateOn") : phrase("translateOff"));
  chat.typing.hidden = !(partnerTyping && phase === "chat");
  chat.typing.textContent = partnerTyping && phase === "chat" ? phrase("typing") : "";
}

function headerText(): string {
  if (phase === "searching") return phrase("looking");
  if (phase === "chat") return connectedSentence();
  if (endReason === "report") return phrase("reportSent");
  if (endReason === "you") return phrase("youDisconnected");
  return phrase("strangerDisconnected");
}

function clearLines() {
  chatEpoch += 1;
  lines = [];
  chat?.messages.replaceChildren();
}

function addLine(line: ChatLine) {
  lines.push(line);
  if (!chat) return;
  const node = renderLine(line);
  line.node = node;
  chat.messages.append(node);
  chat.messages.scrollTop = chat.messages.scrollHeight;
}

function repaint(line: ChatLine) {
  if (!chat || !line.node?.isConnected) return;
  const box = chat.messages;
  const stick = box.scrollHeight - box.scrollTop - box.clientHeight < 48;
  const node = renderLine(line);
  line.node.replaceWith(node);
  line.node = node;
  if (stick) box.scrollTop = box.scrollHeight;
}

function browserShouldTranslate(requested: boolean, line: ChatLine): boolean {
  if (clientTranslateMode === false || !requested) return false;
  return shouldClientTranslate({
    clientTranslate: true,
    autoTranslate,
    text: line.text,
    from: line.sourceLanguage,
    to: line.targetLanguage,
    translatedText: line.translatedText,
  });
}

function wantsBrowserTranslation(requested: boolean, line: ChatLine): boolean {
  if (clientTranslateMode === false || !requested || !autoTranslate) return false;
  const sender = line.sourceLanguage ?? "en";
  const target = line.targetLanguage ?? "";
  const detected = detectSourceLanguage(line.text, sender);
  if (!detected.latin && translationLanguage(detected.code) === translationLanguage(target)) return false;
  if (!detected.latin) line.sourceLanguage = detected.code;
  return browserShouldTranslate(true, {
    ...line,
    sourceLanguage: detected.latin ? sender : detected.code,
  }) || detected.latin;
}

async function askServer(text: string, source: string, target: string) {
  if (!translateSession) return null;
  const response = await fetch("/api/translate", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-afar-session": translateSession,
    },
    body: JSON.stringify({ text, source, target }),
  });
  if (!response.ok) return null;
  const body = await response.json() as { text?: unknown; translated?: unknown };
  if (body.translated === true && typeof body.text === "string") return { text: body.text, translated: true };
  return { text, translated: false };
}

function presentIncoming(line: ChatLine, requested: boolean) {
  const generation = chatEpoch;
  if (wantsBrowserTranslation(requested, line)) {
    line.translating = true;
    const sender = line.sourceLanguage ?? "en";
    const target = line.targetLanguage ?? "";
    void translateVisitorText({
      text: line.text,
      senderLanguage: sender,
      targetLanguage: target,
      memory: browserTranslator,
      fallback: askServer,
    }).then((result) => {
      if (generation !== chatEpoch || !lines.includes(line)) return;
      line.translating = false;
      line.sourceLanguage = result.sourceLanguage;
      if (autoTranslate && clientTranslateMode !== false && result.translated && result.text !== line.text) {
        line.translatedText = result.text;
      }
      repaint(line);
    }).catch(() => {
      if (generation !== chatEpoch || !lines.includes(line)) return;
      line.translating = false;
      repaint(line);
    });
  }
  addLine(line);
}

function translatingNote(): HTMLParagraphElement {
  const note = el("p", "translating-note");
  note.textContent = phrase("translating");
  return note;
}

function renderLine(line: ChatLine): HTMLElement {
  if (line.from === "system") {
    const node = el("p", "system");
    node.dataset.from = "system";
    if (line.safety) node.dataset.testid = "chat-safety";
    node.textContent = line.safety ? phrase("safety") : translateSystem(selectedLanguage, line.text);
    return node;
  }
  if (line.from === "icebreaker") {
    const node = el("div", "icebreaker");
    node.dataset.from = "icebreaker";
    node.dataset.testid = "icebreaker";
    const kicker = el("p", "icebreaker-label");
    kicker.textContent = line.label ? translateSystem(selectedLanguage, line.label) : phrase("icebreaker");
    const prompt = el("p", "icebreaker-text");
    prompt.dir = "auto";
    const translated = Boolean(line.translatedText && line.translatedText !== line.text);
    const showTranslation = translated && line.showOriginal !== true;
    const pending = line.translating === true && !translated;
    prompt.textContent = showTranslation ? line.translatedText ?? line.text : line.text;
    node.append(kicker, prompt);
    if (pending) {
      node.setAttribute("aria-busy", "true");
      node.append(translatingNote());
    } else if (translated) {
      node.append(translationToggle(line));
    }
    return node;
  }
  const row = el("div", `row ${line.from}`);
  row.dataset.from = line.from;
  const bubble = el("div", "bubble");
  bubble.dir = "auto";
  const translated = line.from === "stranger" && Boolean(line.translatedText && line.translatedText !== line.text);
  const showTranslation = translated && line.showOriginal !== true;
  const pending = line.from === "stranger" && line.translating === true && !translated;
  if (!translated && !pending) {
    bubble.textContent = line.text;
  } else {
    const body = el("p", "bubble-text");
    body.dir = "auto";
    body.textContent = showTranslation ? line.translatedText ?? line.text : line.text;
    bubble.append(body);
    if (pending) {
      bubble.setAttribute("aria-busy", "true");
      bubble.append(translatingNote());
    } else {
      bubble.append(translationToggle(line));
    }
  }
  row.append(bubble);
  return row;
}

function translationToggle(line: ChatLine): HTMLButtonElement {
  const showingTranslation = Boolean(line.translatedText) && line.showOriginal !== true;
  const name = endonym(line.sourceLanguage ?? "") || languageName(line.sourceLanguage ?? "");
  const control = button(
    phrase(showingTranslation ? "showOriginal" : "showTranslation", { language: name }),
    "translate-note",
  );
  control.dataset.testid = "translation-toggle";
  control.addEventListener("click", () => {
    line.showOriginal = showingTranslation;
    repaint(line);
  });
  return control;
}

function openReport() {
  if (reportOpen || !canReport || reportSent) return;
  reportOpen = true;
  const backdrop = el("div", "backdrop");
  backdrop.dataset.testid = "report-dialog";
  const dialog = el("div", "dialog");
  dialog.setAttribute("role", "dialog");
  dialog.setAttribute("aria-modal", "true");
  dialog.setAttribute("aria-labelledby", "report-title");
  const title = el("h2", "");
  title.id = "report-title";
  title.textContent = phrase("reportTitle");
  const copy = el("p", "quiet");
  copy.textContent = phrase("reportCopy");
  const reasons = document.createElement("fieldset");
  reasons.className = "reasons";
  const legend = document.createElement("legend");
  legend.className = "field-label";
  legend.textContent = phrase("reason");
  reasons.append(legend);
  for (const reason of REPORT_REASONS) {
    const label = document.createElement("label");
    const radio = document.createElement("input");
    radio.type = "radio";
    radio.name = "reason";
    radio.value = reason.id;
    const text = el("span", "");
    text.textContent = phrase(reason.id === "spam" ? "reasonSpam" : reason.id === "harassment" ? "reasonHarassment" : reason.id === "inappropriate" ? "reasonInappropriate" : "reasonOther");
    label.append(radio, text);
    reasons.append(label);
  }
  const noteLabel = el("label", "field-label");
  noteLabel.htmlFor = "report-note";
  noteLabel.textContent = phrase("noteOptional");
  const note = document.createElement("textarea");
  note.id = "report-note";
  note.maxLength = NOTE_MAX;
  note.rows = 3;
  note.placeholder = phrase("whatHappened");
  note.dataset.testid = "report-note";
  const error = el("p", "form-error");
  error.hidden = true;
  const actions = el("div", "dialog-actions");
  const cancel = button(phrase("cancel"), "btn ghost");
  cancel.addEventListener("click", closeReport);
  const submit = button(phrase("submitReport"), "btn danger");
  submit.dataset.testid = "report-submit";
  submit.addEventListener("click", () => {
    const picked = reasons.querySelector<HTMLInputElement>("input:checked")?.value;
    if (!picked) {
      error.hidden = false;
      error.textContent = phrase("chooseReason");
      return;
    }
    submit.disabled = true;
    error.hidden = true;
    send({ type: "report", reason: picked, note: note.value });
  });
  actions.append(cancel, submit);
  dialog.append(title, copy, reasons, noteLabel, note, error, actions);
  backdrop.append(dialog);
  backdrop.addEventListener("click", (event) => {
    if (event.target === backdrop) closeReport();
  });
  dialog.addEventListener("keydown", (event) => {
    if (event.key !== "Tab") return;
    const focusable = Array.from(dialog.querySelectorAll<HTMLElement>("button, textarea, input")).filter((node) => !node.hasAttribute("disabled"));
    const first = focusable[0];
    const last = focusable[focusable.length - 1];
    if (!first || !last) return;
    if (event.shiftKey && document.activeElement === first) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault();
      first.focus();
    }
  });
  chat?.root.setAttribute("aria-hidden", "true");
  view.append(backdrop);
  reportBackdrop = backdrop;
  reasons.querySelector<HTMLInputElement>("input")?.focus();
}

function closeReport() {
  reportOpen = false;
  reportBackdrop?.remove();
  reportBackdrop = null;
  chat?.root.removeAttribute("aria-hidden");
}

function setReportError(text: string) {
  const error = reportBackdrop?.querySelector<HTMLElement>(".form-error");
  const submit = reportBackdrop?.querySelector<HTMLButtonElement>("[data-testid='report-submit']");
  if (!error) return;
  error.hidden = false;
  error.textContent = text;
  if (submit) submit.disabled = false;
}

function connectSocket() {
  if (banned) return;
  if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) return;
  const proto = location.protocol === "https:" ? "wss:" : "ws:";
  const socket = new WebSocket(`${proto}//${location.host}/ws`);
  ws = socket;
  let opened = false;
  socket.addEventListener("open", () => {
    opened = true;
    attempt = 0;
    flushPending();
  });
  socket.addEventListener("message", (event) => {
    let message: ServerMessage;
    try {
      message = JSON.parse(String(event.data)) as ServerMessage;
    } catch {
      return;
    }
    onServer(message);
  });
  socket.addEventListener("close", (event) => {
    if (ws === socket) ws = null;
    if (banned || event.code === 4003) {
      showBanned(phrase("banned"));
      return;
    }
    if (opened && phase === "chat") {
      phase = "ended";
      endReason = "you";
      partnerTyping = false;
      canReport = !reportSent;
      stopTyping();
      disarmSkip();
      addLine({ from: "system", text: phrase("youDisconnected") });
      updateChrome();
    } else if (opened && phase === "searching") {
      landingNote = phrase("youDisconnected");
      showLanding();
    }
    scheduleReconnect();
  });
}

function scheduleReconnect() {
  if (banned) return;
  window.clearTimeout(reconnectTimer);
  const delay = Math.min(8000, 400 * 2 ** attempt);
  attempt += 1;
  reconnectTimer = window.setTimeout(connectSocket, delay);
}

function flushPending() {
  if (!pending || !ws || ws.readyState !== WebSocket.OPEN) return;
  ws.send(JSON.stringify(pending));
  pending = null;
}

function send(message: ClientMessage) {
  if (ws && ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(message));
    return;
  }
  if (message.type === "typing" || message.type === "message" || message.type === "next_question" || message.type === "auto_translate") return;
  pending = message;
  connectSocket();
}

function onServer(message: ServerMessage) {
  if (message.type === "hello") {
    if (message.session) translateSession = message.session;
    if (message.translateEmail.includes("@")) translateEmail = message.translateEmail;
    return;
  }
  if (message.type === "banned") {
    showBanned(message.text);
    return;
  }
  if (banned) return;
  if (message.type === "online") {
    onlineCount = message.count;
    if (onlineEl) onlineEl.textContent = phrase("online", { count: message.count });
    return;
  }
  if (message.type === "status") {
    if (typeof message.clientTranslate === "boolean") clientTranslateMode = message.clientTranslate;
    if (message.state === "connected" && message.countryName) countryLabel = message.countryName;
    if (message.state === "idle") {
      showLanding();
      return;
    }
    if (message.state === "searching") {
      safetyShown = false;
      phase = "searching";
      endReason = null;
      reportSent = false;
      canReport = false;
      partnerTyping = false;
      partnerLanguage = "";
      disarmSkip();
      stopTyping();
      resetQuestionCooldown();
      ensureChat();
      clearLines();
      updateChrome();
      return;
    }
    if (message.state === "connected") {
      phase = "chat";
      endReason = null;
      canReport = true;
      reportSent = false;
      partnerLanguage = message.language ?? "";
      ensureChat();
      updateChrome();
      if (!safetyShown) {
        safetyShown = true;
        addLine({ from: "system", text: phrase("safety"), safety: true });
      }
      if (!reportOpen) chat?.input.focus();
      return;
    }
    phase = "ended";
    endReason = message.endReason ?? "partner";
    partnerTyping = false;
    resetQuestionCooldown();
    if (endReason === "report") {
      reportSent = true;
      canReport = false;
      closeReport();
    } else {
      canReport = !reportSent;
    }
    stopTyping();
    disarmSkip();
    ensureChat();
    updateChrome();
    return;
  }
  if (message.type === "system") {
    ensureChat();
    if (message.text.startsWith("Connected with a stranger")) {
      addLine({ from: "system", text: connectedSentence() });
      return;
    }
    addLine({ from: "system", text: translateSystem(selectedLanguage, message.text) });
    return;
  }
  if (message.type === "chat") {
    ensureChat();
    const original = message.originalText ?? message.text;
    const translated = message.translatedText && message.translatedText !== original ? message.translatedText : undefined;
    presentIncoming({
      from: "stranger",
      text: original,
      translatedText: translated,
      sourceLanguage: message.sourceLanguage,
      targetLanguage: message.targetLanguage,
    }, message.clientTranslate === true);
    return;
  }
  if (message.type === "icebreaker") {
    ensureChat();
    const translated = message.translatedText && message.translatedText !== message.text ? message.translatedText : undefined;
    presentIncoming({
      from: "icebreaker",
      text: message.text,
      label: message.label,
      translatedText: translated,
      sourceLanguage: message.sourceLanguage ?? "en",
      targetLanguage: message.targetLanguage,
    }, message.clientTranslate === true);
    armQuestionCooldown();
    return;
  }
  if (message.type === "typing") {
    partnerTyping = message.active && phase === "chat";
    updateChrome();
    return;
  }
  if (message.type === "report_received") {
    reportSent = true;
    canReport = false;
    closeReport();
    updateChrome();
    return;
  }
  if (message.type === "error") {
    if (message.code === "rate_limit" && lastSent) {
      const last = lines[lines.length - 1];
      if (last?.from === "you" && last.text === lastSent && chat) {
        lines.pop();
        chat.messages.lastElementChild?.remove();
        chat.input.value = lastSent;
      }
    }
    const shownError = translateError(selectedLanguage, message.code, message.text);
    if (reportOpen && ["report_failed", "note", "bad_reason", "no_session", "already_reported", "report_limit"].includes(message.code)) {
      setReportError(shownError);
    }
    ensureChat();
    addLine({ from: "system", text: shownError });
    updateChrome();
  }
}

function showBanned(text: string) {
  banned = true;
  window.clearTimeout(reconnectTimer);
  closeReport();
  chat = null;
  document.title = `${phrase("banned").replace(/\.$/, "")} · Afar`;
  ws?.close();
  const main = el("main", "landing");
  const card = el("div", "card");
  const title = el("h1", "wordmark");
  title.textContent = "Afar";
  const copy = el("p", "lede");
  copy.dataset.testid = "banned";
  copy.textContent = text;
  card.append(title, copy);
  main.append(card);
  view.replaceChildren(main);
}

function onTypingActivity() {
  if (phase !== "chat") return;
  if (!typing) {
    typing = true;
    send({ type: "typing", active: true });
    window.clearInterval(typingPulse);
    typingPulse = window.setInterval(() => {
      if (typing) send({ type: "typing", active: true });
    }, 2000);
  }
  window.clearTimeout(typingStop);
  typingStop = window.setTimeout(stopTyping, 1200);
}

function stopTyping() {
  window.clearTimeout(typingStop);
  window.clearInterval(typingPulse);
  if (!typing) return;
  typing = false;
  send({ type: "typing", active: false });
}

window.addEventListener("keydown", (event) => {
  if (event.key !== "Escape") return;
  if (reportOpen) {
    event.preventDefault();
    closeReport();
    return;
  }
  if (preferredOpen) {
    event.preventDefault();
    closePreferredPanel();
    return;
  }
  if (countryOpen) {
    event.preventDefault();
    closeCountryPanel();
    return;
  }
  if (phase !== "chat") return;
  event.preventDefault();
  if (!skipArmed) armSkip();
  else confirmSkip();
});

window.addEventListener("pagehide", () => {
  stopTyping();
  ws?.close();
});

function el<K extends keyof HTMLElementTagNameMap>(tag: K, className: string): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  return node;
}

function button(text: string, className: string): HTMLButtonElement {
  const node = document.createElement("button");
  node.type = "button";
  node.className = className;
  node.textContent = text;
  return node;
}
