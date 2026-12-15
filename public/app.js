import { renderAssistantMarkdown } from "./assistantMarkdown.js";

const API = "/api/v1";
const TOKEN_KEY = "dreamline_access_token";

const $ = (selector) => document.querySelector(selector);
const authScreen = $("#auth-screen");
const chatScreen = $("#chat-screen");
const authForm = $("#auth-form");
const authError = $("#auth-error");
const authSubmit = $("#auth-submit");
const nameField = $("#name-field");
const displayNameInput = $("#display-name");
const emailInput = $("#email");
const passwordInput = $("#password");
const messageInput = $("#message-input");
const sendButton = $("#send-button");
const chatAttachmentButton = $("#chat-attachment-button");
const chatAttachmentInput = $("#chat-attachment-input");
const chatAttachmentList = $("#chat-attachment-list");
const imageGenerationButton = $("#image-generation-button");
const projectUploadButton = $("#project-upload-button");
const projectFileInput = $("#project-file-input");
const researchButton = $("#research-button");
const researchAutoToggle = $("#research-auto-toggle");
const researchStatus = $("#research-status");
const activityList = $("#activity-list");
const activityDialog = $("#activity-dialog");
const activityForm = $("#activity-form");
const locationButton = $("#share-location");
const locationStatus = $("#location-status");
const locationMapLink = $("#location-map-link");
const weatherButton = $("#weather-button");
const weatherStatus = $("#weather-status");
const forecastButton = $("#forecast-button");
const reverseGeocodeButton = $("#reverse-geocode-button");
const nearbyCategory = $("#nearby-category");
const nearbyRadius = $("#nearby-radius");
const nearbyButton = $("#nearby-button");
const nearbyResults = $("#nearby-results");
const messageList = $("#messages");
const welcome = $("#welcome");
const historyList = $("#conversation-list");
const toast = $("#toast");
const databaseStatus = $("#database-status");
const databaseStatusLabel = $("#database-status-label");

let authMode = "login";
let token = sessionStorage.getItem(TOKEN_KEY);
let currentUser = null;
let currentConversationId = null;
let isSending = false;
let isAuditing = false;
let isGeneratingImage = false;
let selectedChatFiles = [];
let isLocating = false;
let researchConfigured = false;
let researchEnabled = false;
let autoResearchEnabled = false;
let webSearchProviders = [];
let websiteExtractionConfigured = false;
let websiteExtractionProviders = [];
let editingActivityId = null;
let locationRequestId = 0;
let pendingLocation = null;
let weatherRequestId = 0;
let weatherController = null;
let isWeatherLoading = false;
let isForecastLoading = false;
let isReverseGeocodeLoading = false;
let nearbyRequestId = 0;
let nearbyController = null;
let isNearbyLoading = false;
let toastTimer;
let databaseStatusCheckInFlight = false;

function setDatabaseStatus(status) {
  const states = {
    checking: ["Checking database", "Checking MongoDB availability", "checking"],
    ready: ["Database ready", "MongoDB is reachable.", "ready"],
    unavailable: ["Database unavailable", "MongoDB is unreachable. Chat and account data may fail.", "unavailable"]
  };
  const [label, description, state] = states[status];
  databaseStatus.dataset.status = state;
  databaseStatusLabel.textContent = label;
  databaseStatus.setAttribute("aria-label", description);
  databaseStatus.title = description;
}

async function refreshDatabaseStatus() {
  if (databaseStatusCheckInFlight) return;
  databaseStatusCheckInFlight = true;
  try {
    const response = await fetch(`${API}/health/ready`, { cache: "no-store" });
    const payload = await response.json().catch(() => null);
    const ready = response.ok
      && payload?.data?.status === "ready"
      && payload?.data?.dependencies?.mongodb === "connected";
    setDatabaseStatus(ready ? "ready" : "unavailable");
  } catch {
    setDatabaseStatus("unavailable");
  } finally {
    databaseStatusCheckInFlight = false;
  }
}

function showToast(message) {
  toast.textContent = message;
  toast.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { toast.hidden = true; }, 5000);
}

async function api(path, { method = "GET", body, signal } = {}) {
  const headers = {};
  if (token) headers.Authorization = `Bearer ${token}`;
  if (body !== undefined) headers["Content-Type"] = "application/json";
  const response = await fetch(`${API}${path}`, {
    method,
    headers,
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    signal
  });
  const payload = response.status === 204 ? null : await response.json().catch(() => null);
  if (!response.ok) {
    if (response.status === 401 && token) {
      signOut();
      throw new Error("Your session expired. Please sign in again.");
    }
    throw new Error(payload?.error?.message || `Request failed (${response.status}).`);
  }
  return payload?.data;
}

function showAuth() {
  authScreen.hidden = false;
  chatScreen.hidden = true;
  $("#email").focus();
}

function showChat() {
  authScreen.hidden = true;
  chatScreen.hidden = false;
  messageInput.focus();
}

function setAuthMode(mode) {
  authMode = mode;
  const registering = mode === "register";
  $("#login-tab").classList.toggle("active", !registering);
  $("#register-tab").classList.toggle("active", registering);
  $("#login-tab").setAttribute("aria-selected", String(!registering));
  $("#register-tab").setAttribute("aria-selected", String(registering));
  nameField.hidden = !registering;
  displayNameInput.required = registering;
  passwordInput.autocomplete = registering ? "new-password" : "current-password";
  $("#auth-title").innerHTML = registering ? "A space that’s<br>ready for your ideas." : "A little more clarity,<br>whenever you need it.";
  $("#auth-submit").textContent = registering ? "Create account" : "Sign in";
  authError.hidden = true;
}

function setProfile(user) {
  currentUser = user;
  const name = user.displayName || user.email || "Your account";
  $("#profile-name").textContent = name;
  $("#profile-email").textContent = user.email || "";
  $("#avatar").textContent = name.trim().charAt(0).toUpperCase() || "D";
  restoreAutoResearchPreference(user);
}

function autoResearchPreferenceKey(user = currentUser) {
  return user?.id ? `dreamline_auto_research:${user.id}` : null;
}

function restoreAutoResearchPreference(user) {
  const key = autoResearchPreferenceKey(user);
  try {
    autoResearchEnabled = Boolean(key && localStorage.getItem(key) === "true");
  } catch {
    autoResearchEnabled = false;
    showToast("The browser couldn't load your automatic research preference. You can still enable research for one message.");
  }
  researchAutoToggle.checked = autoResearchEnabled;
}

function addMessage(role, text = "") {
  welcome.hidden = true;
  const row = document.createElement("article");
  row.className = `message ${role}`;
  const avatar = document.createElement("span");
  avatar.className = "message-avatar";
  avatar.textContent = role === "user" ? ($("#avatar").textContent || "Y") : "✳";
  avatar.setAttribute("aria-hidden", "true");
  const content = document.createElement("div");
  content.className = "message-body";
  if (role === "assistant") renderAssistantMarkdown(content, text);
  else content.textContent = text;
  if (role === "user") {
    row.append(content, avatar);
  } else {
    row.append(avatar, content);
  }
  messageList.append(row);
  scrollToBottom();
  return content;
}

function addTyping() {
  const body = addMessage("assistant");
  const dots = document.createElement("span");
  dots.className = "typing";
  dots.setAttribute("aria-label", "DreamLine AI is thinking");
  dots.innerHTML = "<i></i><i></i><i></i>";
  body.append(dots);
  scrollToBottom();
  return { body, dots };
}

function scrollToBottom() {
  const scroller = $("#chat-scroll");
  requestAnimationFrame(() => { scroller.scrollTop = scroller.scrollHeight; });
}

function clearChat() {
  clearPendingLocation();
  clearChatAttachments();
  messageList.replaceChildren();
  welcome.hidden = false;
  currentConversationId = null;
  document.querySelectorAll(".conversation-item").forEach((item) => item.classList.remove("active"));
}

const CHAT_ATTACHMENT_TEXT_EXTENSIONS = new Set([
  ".c", ".cc", ".cfg", ".conf", ".cpp", ".cs", ".css", ".cxx", ".go", ".gradle",
  ".h", ".hpp", ".htm", ".html", ".ini", ".java", ".js", ".json", ".jsonl", ".jsx",
  ".kt", ".log", ".lua", ".md", ".mjs", ".php", ".pl", ".properties", ".ps1", ".py",
  ".rb", ".rs", ".sass", ".scala", ".scss", ".sh", ".sql", ".svelte", ".swift", ".toml",
  ".ts", ".tsx", ".txt", ".vue", ".xml", ".yaml", ".yml"
]);
const CHAT_ATTACHMENT_IMAGE_TYPES = new Set(["image/png", "image/jpeg", "image/webp", "image/gif"]);
const CHAT_ATTACHMENT_IMAGE_EXTENSIONS = new Set([".png", ".jpg", ".jpeg", ".webp", ".gif"]);

function renderChatAttachments() {
  chatAttachmentList.replaceChildren();
  chatAttachmentList.hidden = selectedChatFiles.length === 0;
  selectedChatFiles.forEach((file, index) => {
    const item = document.createElement("span");
    item.className = "chat-attachment-item";
    const name = document.createElement("span");
    name.textContent = `${file.name} (${(file.size / 1024).toFixed(0)} KiB)`;
    const remove = document.createElement("button");
    remove.type = "button";
    remove.className = "chat-attachment-remove";
    remove.textContent = "Remove";
    remove.setAttribute("aria-label", `Remove ${file.name}`);
    remove.addEventListener("click", () => {
      selectedChatFiles = selectedChatFiles.filter((_, fileIndex) => fileIndex !== index);
      renderChatAttachments();
    });
    item.append(name, remove);
    chatAttachmentList.append(item);
  });
}

function clearChatAttachments() {
  selectedChatFiles = [];
  chatAttachmentInput.value = "";
  renderChatAttachments();
}

function addChatAttachments(files) {
  const incoming = Array.from(files);
  const next = [...selectedChatFiles, ...incoming];
  if (next.length > 4) {
    showToast("Attach at most four files to a message.");
    return;
  }
  let totalBytes = 0;
  let totalTextBytes = 0;
  for (const file of next) {
    totalBytes += file.size;
    if (file.size > 4 * 1024 * 1024 || totalBytes > 10 * 1024 * 1024) {
      showToast("Each file must be 4 MiB or smaller, and attachments must total 10 MiB or less.");
      return;
    }
    const extension = file.name.slice(file.name.lastIndexOf(".")).toLowerCase();
    if (CHAT_ATTACHMENT_IMAGE_TYPES.has(file.type) || CHAT_ATTACHMENT_IMAGE_EXTENSIONS.has(extension)) continue;
    if (!CHAT_ATTACHMENT_TEXT_EXTENSIONS.has(extension)) {
      showToast(`"${file.name}" is not a supported image, text, or source-code file.`);
      return;
    }
    if (file.size > 256 * 1024) {
      showToast(`"${file.name}" exceeds the 256 KiB text-file limit.`);
      return;
    }
    totalTextBytes += file.size;
    if (totalTextBytes > 512 * 1024) {
      showToast("Text and source attachments must total 512 KiB or less.");
      return;
    }
  }
  selectedChatFiles = next;
  renderChatAttachments();
}

function conversationTitle(conversation) {
  return (conversation.title || "New conversation").trim() || "New conversation";
}

async function loadConversations() {
  try {
    const data = await api("/conversations?limit=50");
    renderConversationList(data.conversations || []);
  } catch (error) {
    showToast(error.message);
  }
}

const activityStatuses = [
  ["planned", "Planned"],
  ["in_progress", "In progress"],
  ["paused", "Paused"],
  ["completed", "Completed"]
];

function renderActivities(activities) {
  activityList.replaceChildren();
  if (!activities.length) {
    const empty = document.createElement("p");
    empty.className = "empty-history";
    empty.textContent = "Plans you choose to track will appear here.";
    activityList.append(empty);
    return;
  }
  for (const activity of activities) {
    const item = document.createElement("article");
    item.className = "activity-item";
    const title = document.createElement("strong");
    title.className = "activity-item-title";
    title.textContent = activity.title;
    item.append(title);
    if (activity.notes) {
      const notes = document.createElement("span");
      notes.className = "activity-item-notes";
      notes.textContent = activity.notes;
      item.append(notes);
    }

    const controls = document.createElement("div");
    controls.className = "activity-item-controls";
    const status = document.createElement("select");
    status.setAttribute("aria-label", `Status for ${activity.title}`);
    for (const [value, label] of activityStatuses) {
      const option = document.createElement("option");
      option.value = value;
      option.textContent = label;
      option.selected = activity.status === value;
      status.append(option);
    }
    status.addEventListener("change", async () => {
      try {
        await api(`/activities/${encodeURIComponent(activity.id)}`, { method: "PATCH", body: { status: status.value } });
        await loadActivities();
      } catch (error) {
        showToast(error.message);
        await loadActivities();
      }
    });

    const remove = document.createElement("button");
    remove.type = "button";
    remove.className = "activity-delete";
    remove.textContent = "Delete";
    remove.setAttribute("aria-label", `Delete ${activity.title}`);
    remove.addEventListener("click", async () => {
      if (!window.confirm(`Delete "${activity.title}" from your tracked activities?`)) return;
      try {
        await api(`/activities/${encodeURIComponent(activity.id)}`, { method: "DELETE" });
        await loadActivities();
      } catch (error) {
        showToast(error.message);
      }
    });
    const edit = document.createElement("button");
    edit.type = "button";
    edit.className = "activity-delete";
    edit.textContent = "Edit";
    edit.setAttribute("aria-label", `Edit ${activity.title}`);
    edit.addEventListener("click", () => openActivityDialog(activity));
    controls.append(status, edit, remove);
    item.append(controls);
    activityList.append(item);
  }
}

async function loadActivities() {
  try {
    const data = await api("/activities");
    renderActivities(data.activities || []);
  } catch (error) {
    showToast(error.message);
  }
}

async function loadResearchStatus() {
  try {
    const data = await api("/research/status");
    researchConfigured = data.enabled === true;
    webSearchProviders = (data.providers || []).filter((provider) => provider.configured === true);
    websiteExtractionConfigured = data.websiteExtractionEnabled === true;
    websiteExtractionProviders = (data.websiteExtractionProviders || [])
      .filter((provider) => provider.configured === true);
    updateResearchControls();
    updateResearchStatus();
  } catch (error) {
    researchConfigured = false;
    webSearchProviders = [];
    websiteExtractionProviders = [];
    updateResearchControls();
    updateResearchStatus();
    showToast(error.message);
  }
}

function setResearchEnabled(enabled) {
  researchEnabled = enabled && researchConfigured && !autoResearchEnabled;
  researchButton.setAttribute("aria-pressed", String(researchEnabled));
  updateResearchControls();
  updateResearchStatus();
}

function setAutoResearchEnabled(enabled) {
  const key = autoResearchPreferenceKey();
  autoResearchEnabled = enabled && researchConfigured;
  if (key) {
    try {
      localStorage.setItem(key, String(autoResearchEnabled));
    } catch {
      autoResearchEnabled = false;
      showToast("The browser couldn't save this preference. Auto-search remains off; use Research next message instead.");
    }
  }
  researchAutoToggle.checked = autoResearchEnabled;
  if (autoResearchEnabled) researchEnabled = false;
  setResearchEnabled(researchEnabled);
}

function updateResearchControls() {
  const busy = isSending || isAuditing;
  researchButton.disabled = !researchConfigured || busy || autoResearchEnabled;
  researchButton.textContent = autoResearchEnabled
    ? "Auto research is on"
    : researchEnabled
      ? "Cancel web research"
      : "Research next message";
  researchAutoToggle.disabled = !researchConfigured || busy;
}

function updateResearchStatus() {
  if (!researchConfigured) {
    researchStatus.textContent = "Web research unavailable. Configure TAVILY_API_KEY or EXA_API_KEY, or check keyless DuckDuckGo availability.";
    return;
  }
  const providerNames = webSearchProviders.map((provider) => provider.name);
  const providers = providerNames.join(", ");
  const selection = `Search uses all configured providers: ${providers || "none"}.`;
  const consent = autoResearchEnabled
    ? "Auto-search is on: it searches when current facts or online sources are needed; other messages won't go to a search provider."
    : researchEnabled
      ? "Research is approved for the next message; it searches only when useful."
      : "Research is off. Enable Auto-search when useful or approve one message.";
  researchStatus.textContent = `${consent} ${selection} Research sends the message and recent user context to each provider; provider fees and rate limits may apply. Page extraction ${websiteExtractionDescription()}.`;
}

function websiteExtractionDescription() {
  if (!websiteExtractionConfigured) return "is unavailable until Firecrawl or Jina Reader is configured";
  const providers = websiteExtractionProviders.map((provider) => provider.name).join(" and ");
  const pdfNote = websiteExtractionProviders.some((provider) => provider.id === "jina") ? " (PDFs prefer Jina Reader)" : "";
  return `is available through ${providers}${pdfNote}`;
}

function showResearchProviderUsed(sources) {
  const providerIds = [...new Set((sources || [])
    .map((source) => source?.provider)
    .filter((providerId) => typeof providerId === "string"))];
  if (!providerIds.length) return;
  const names = providerIds.map((id) =>
    [...webSearchProviders, ...websiteExtractionProviders].find((provider) => provider.id === id)?.name ?? id
  );
  researchStatus.textContent = `This response used ${names.join(", ")}.`;
}

function renderConversationList(conversations) {
  historyList.replaceChildren();
  if (!conversations.length) {
    const empty = document.createElement("p");
    empty.className = "empty-history";
    empty.textContent = "Your conversations will appear here.";
    historyList.append(empty);
    return;
  }
  for (const conversation of conversations) {
    const item = document.createElement("button");
    item.type = "button";
    item.className = `conversation-item${conversation.id === currentConversationId ? " active" : ""}`;
    item.setAttribute("aria-label", `Open ${conversationTitle(conversation)}`);
    const icon = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    icon.setAttribute("viewBox", "0 0 24 24");
    icon.setAttribute("aria-hidden", "true");
    const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
    path.setAttribute("d", "M20 11.5a7.5 7.5 0 0 1-7.5 7.5H5l-2 2v-9.5A7.5 7.5 0 0 1 10.5 4h2A7.5 7.5 0 0 1 20 11.5Z");
    icon.append(path);
    const title = document.createElement("span");
    title.textContent = conversationTitle(conversation);
    item.append(icon, title);
    item.addEventListener("click", () => openConversation(conversation.id));
    historyList.append(item);
  }
}

async function openConversation(id) {
  clearPendingLocation();
  try {
    const data = await api(`/conversations/${encodeURIComponent(id)}?limit=100`);
    currentConversationId = id;
    messageList.replaceChildren();
    welcome.hidden = true;
    for (const message of data.messages || []) addMessage(message.role, message.content);
    renderConversationList((await api("/conversations?limit=50")).conversations || []);
    $("#sidebar").classList.remove("open");
    scrollToBottom();
  } catch (error) {
    showToast(error.message);
  }
}

async function getOrCreateConversation() {
  if (currentConversationId) return currentConversationId;
  const data = await api("/conversations", { method: "POST", body: {} });
  currentConversationId = data.conversation.id;
  return currentConversationId;
}

function parseSseBlock(block) {
  let eventType = "message";
  const data = [];
  for (const line of block.split(/\r?\n/)) {
    if (line.startsWith("event:")) eventType = line.slice(6).trim();
    else if (line.startsWith("data:")) data.push(line.slice(5).trimStart());
  }
  if (!data.length) return null;
  try {
    return { type: eventType, ...JSON.parse(data.join("\n")) };
  } catch {
    return null;
  }
}

async function streamMessage(conversationId, content, signal, pending, locationContext, research, attachments = []) {
  const headers = {
    Authorization: `Bearer ${token}`,
    Accept: "text/event-stream"
  };
  let requestBody;
  if (attachments.length) {
    const form = new FormData();
    form.append("content", content);
    form.append("confirmProviderProcessing", "true");
    if (locationContext) form.append("locationContext", JSON.stringify(locationContext));
    if (research) form.append("research", "true");
    for (const file of attachments) form.append("attachments", file, file.name);
    requestBody = form;
  } else {
    headers["Content-Type"] = "application/json";
    requestBody = JSON.stringify({ content, ...(locationContext ? { locationContext } : {}), ...(research ? { research: true } : {}) });
  }
  const response = await fetch(`${API}/conversations/${encodeURIComponent(conversationId)}/stream`, {
    method: "POST",
    headers,
    body: requestBody,
    signal
  });
  if (!response.ok) {
    const payload = await response.json().catch(() => null);
    if (response.status === 401) {
      signOut();
      throw new Error("Your session expired. Please sign in again.");
    }
    const error = new Error(payload?.error?.message || `Request failed (${response.status}).`);
    error.code = payload?.error?.code;
    throw error;
  }
  if (!response.body) throw new Error("This browser does not support streamed responses.");

  const { body, dots } = pending;
  let answer = "";
  let buffer = "";
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true }).replace(/\r\n/g, "\n");
      let boundary = buffer.indexOf("\n\n");
      while (boundary !== -1) {
        const event = parseSseBlock(buffer.slice(0, boundary));
        buffer = buffer.slice(boundary + 2);
        if (event?.type === "text") {
          answer += event.delta || "";
          dots.remove();
          body.textContent = answer;
          scrollToBottom();
        } else if (event?.type === "done") {
          const result = event.response?.result;
          if (!answer && result?.text) answer = result.text;
          dots.remove();
          renderAssistantMarkdown(body, answer || "I couldn't produce a response this time.");
          showResearchProviderUsed(result?.sources);
          await loadConversations();
        } else if (event?.type === "error") {
          throw new Error(event.error?.message || "The response stream failed.");
        }
        boundary = buffer.indexOf("\n\n");
      }
    }
  } catch (error) {
    dots.remove();
    if (answer) renderAssistantMarkdown(body, `${answer}\n\n(Response interrupted.)`);
    throw error;
  } finally {
    reader.releaseLock();
  }
  dots.remove();
  if (!answer) renderAssistantMarkdown(body, "The response ended before any text arrived.");
}

async function sendMessage(text) {
  const attachments = [...selectedChatFiles];
  const typedContent = text.trim();
  if ((!typedContent && !attachments.length) || isSending || isAuditing || isGeneratingImage) return;
  if (attachments.length) {
    const names = attachments.map((file) => `• ${file.name}`).join("\n");
    const consent = window.confirm(
      `Send these files to the AI provider configured for DreamLine AI?\n\n${names}\n\nThe provider will receive the file contents for analysis, including embedded image metadata such as location. Remove sensitive metadata before attaching if you do not want it shared. Raw attachments are not saved in conversation history.`
    );
    if (!consent) return;
  }
  const content = typedContent || "Please analyze the attached file(s).";
  const displayedContent = attachments.length
    ? `${content}\n\n${attachments.map((file) => `[Attached file: ${file.name}]`).join("\n")}`
    : content;
  const locationContext = pendingLocation;
  const research = researchConfigured && (researchEnabled || autoResearchEnabled);
  clearPendingLocation();
  setResearchEnabled(false);
  isSending = true;
  setComposerBusy(true);
  addMessage("user", displayedContent);
  messageInput.value = "";
  resizeComposer();
  const thinking = addTyping();
  try {
    const conversationId = await getOrCreateConversation();
    await streamMessage(conversationId, content, undefined, thinking, locationContext, research, attachments);
    if (attachments.length) clearChatAttachments();
  } catch (error) {
    thinking?.dots.remove();
    const message = error.name === "AbortError" ? "Request cancelled." : error.message;
    if (thinking && !thinking.body.textContent.trim()) {
      renderAssistantMarkdown(thinking.body, `I couldn't complete that response: ${message}`);
    }
    showToast(message);
    if (currentConversationId) await loadConversations();
  } finally {
    isSending = false;
    setComposerBusy(false);
    messageInput.focus();
  }
}

async function generateImageFromPrompt() {
  const prompt = messageInput.value.trim();
  if (!prompt || isSending || isAuditing || isGeneratingImage) {
    if (!prompt) showToast("Describe the image you want in the message box first.");
    return;
  }
  const consent = window.confirm(
    "Send this prompt to an eligible free UnoRouter image-generation model?\n\nGenerated images are shown for this page session and are not saved to conversation history."
  );
  if (!consent) return;

  isGeneratingImage = true;
  setComposerBusy(true);
  imageGenerationButton.textContent = "Generating image...";
  addMessage("user", `Generate an image: ${prompt}`);
  messageInput.value = "";
  resizeComposer();
  const thinking = addTyping();
  try {
    const result = await api("/ai/images/generate", { method: "POST", body: { prompt } });
    thinking.dots.remove();
    const image = result?.image;
    if (!image || (!image.data && !image.url)) throw new Error("The provider returned no image.");
    const source = image.data ? `data:${image.mimeType};base64,${image.data}` : image.url;
    const preview = document.createElement("img");
    preview.className = "generated-image";
    preview.alt = `AI-generated image for: ${prompt}`;
    preview.loading = "lazy";
    preview.referrerPolicy = "no-referrer";
    preview.src = source;
    const download = document.createElement("a");
    download.className = "generated-image-download";
    download.textContent = "Open or download image";
    download.href = source;
    download.target = "_blank";
    download.rel = "noopener noreferrer";
    download.referrerPolicy = "no-referrer";
    thinking.body.append(preview, download);
    scrollToBottom();
    showToast(`Image generated with ${result.model?.id || "a free UnoRouter model"}.`);
  } catch (error) {
    thinking?.dots.remove();
    const message = error.name === "AbortError" ? "Image generation cancelled." : error.message;
    if (thinking && !thinking.body.textContent.trim()) {
      renderAssistantMarkdown(thinking.body, `I couldn't generate that image: ${message}`);
    }
    showToast(message);
  } finally {
    isGeneratingImage = false;
    imageGenerationButton.textContent = "Generate image";
    setComposerBusy(false);
    messageInput.focus();
  }
}

function setComposerBusy(busy) {
  sendButton.disabled = busy;
  messageInput.disabled = busy;
  chatAttachmentButton.disabled = busy;
  locationButton.disabled = busy || isLocating;
  weatherButton.disabled = busy || isWeatherLoading || !pendingLocation;
  forecastButton.disabled = busy || isForecastLoading || !pendingLocation;
  reverseGeocodeButton.disabled = busy || isReverseGeocodeLoading || !pendingLocation;
  nearbyCategory.disabled = busy || isNearbyLoading;
  nearbyRadius.disabled = busy || isNearbyLoading;
  nearbyButton.disabled = busy || isNearbyLoading || !pendingLocation;
  projectUploadButton.disabled = busy;
  imageGenerationButton.disabled = busy;
  updateResearchControls();
}

function openActivityDialog(activity) {
  activityForm.reset();
  editingActivityId = activity?.id ?? null;
  $("#activity-title").value = activity?.title ?? "";
  $("#activity-notes").value = activity?.notes ?? "";
  $("#activity-status").value = activity?.status ?? "planned";
  activityDialog.querySelector("h2").textContent = activity ? "Edit activity" : "Track an activity";
  activityForm.querySelector('button[type="submit"]').textContent = activity ? "Save changes" : "Save activity";
  activityDialog.showModal();
  $("#activity-title").focus();
}

async function auditProject(file) {
  if (isSending || isAuditing || isGeneratingImage) return;
  const consent = window.confirm(
    `Send eligible source files from "${file.name}" to the AI provider configured for DreamLine AI?\n\nLikely secrets, binary files, lockfiles, dependency/build folders, and oversized files are skipped. The app does not execute uploaded code. The AI provider will receive the source included in each review batch.`
  );
  if (!consent) {
    projectFileInput.value = "";
    return;
  }

  isAuditing = true;
  setComposerBusy(true);
  projectUploadButton.textContent = "Auditing project...";
  try {
    const form = new FormData();
    form.append("project", file);
    form.append("confirmProviderProcessing", "true");
    const response = await fetch(`${API}/projects/audit`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}` },
      body: form
    });
    if (!response.ok) {
      const payload = await response.json().catch(() => null);
      if (response.status === 401) {
        signOut();
        throw new Error("Your session expired. Please sign in again.");
      }
      throw new Error(payload?.error?.message || `Project audit failed (${response.status}).`);
    }
    if (!response.headers.get("content-type")?.includes("application/zip")) {
      throw new Error("The audit finished, but the server did not return a ZIP archive.");
    }

    const archive = await response.blob();
    const url = URL.createObjectURL(archive);
    const link = document.createElement("a");
    link.href = url;
    link.download = "dreamline-project-audit.zip";
    document.body.append(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 60_000);
    showToast(
      `Audit complete; download starting. Reviewed ${response.headers.get("X-Project-Files-Reviewed") || "0"} files; ` +
      `${response.headers.get("X-Project-Files-Changed") || "0"} changed; ` +
      `${response.headers.get("X-Project-Findings") || "0"} findings.`
    );
  } catch (error) {
    showToast(error.message);
  } finally {
    isAuditing = false;
    setComposerBusy(false);
    projectUploadButton.textContent = "Audit a project";
    projectFileInput.value = "";
    messageInput.focus();
  }
}

function clearPendingLocation() {
  locationRequestId += 1;
  weatherRequestId += 1;
  weatherController?.abort();
  weatherController = null;
  isWeatherLoading = false;
  isForecastLoading = false;
  isReverseGeocodeLoading = false;
  nearbyRequestId += 1;
  nearbyController?.abort();
  nearbyController = null;
  isNearbyLoading = false;
  isLocating = false;
  pendingLocation = null;
  locationButton.disabled = isSending || isAuditing;
  weatherButton.hidden = true;
  weatherButton.disabled = true;
  weatherButton.textContent = "Check local weather";
  forecastButton.hidden = true;
  forecastButton.disabled = true;
  reverseGeocodeButton.hidden = true;
  reverseGeocodeButton.disabled = true;
  weatherStatus.hidden = true;
  weatherStatus.textContent = "";
  for (const element of [$("#nearby-category-label"), nearbyCategory, $("#nearby-radius-label"), nearbyRadius, nearbyButton]) {
    element.hidden = true;
  }
  nearbyCategory.disabled = false;
  nearbyRadius.disabled = false;
  nearbyResults.hidden = true;
  nearbyResults.replaceChildren();
  locationButton.setAttribute("aria-label", "Share current location once with DreamLine AI");
  locationButton.querySelector("span").textContent = "Share location";
  locationStatus.textContent = "Web search cannot see your location. Share it only when you choose. A 'Where am I?' reply includes and saves coordinates; location metadata is not otherwise saved.";
  locationMapLink.hidden = true;
  locationMapLink.removeAttribute("href");
}

function locationErrorMessage(error) {
  if (error.code === 1) return "Location permission was denied. Allow location access for this site in your browser settings, then try again.";
  if (error.code === 2) return "Your device could not determine a location. Check that location services are enabled and try again.";
  if (error.code === 3) return "Finding your location timed out. Check device location services and try again.";
  return "Could not get your location. Check your device settings and try again.";
}

const GOOD_ENOUGH_ACCURACY_METERS = 30;
const MAX_LOCATION_WAIT_MS = 15_000;
const STREET_LOOKUP_MAX_ACCURACY_METERS = 500;

function captureBestPosition(onProgress) {
  return new Promise((resolve, reject) => {
    let best = null;
    let watchId = null;
    let timer = null;
    let finished = false;
    const finish = (action) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      if (watchId !== null) navigator.geolocation.clearWatch(watchId);
      action();
    };
    watchId = navigator.geolocation.watchPosition(
      (position) => {
        const accuracy = position.coords.accuracy;
        const age = Date.now() - position.timestamp;
        if (
          !Number.isFinite(accuracy) || accuracy <= 0 ||
          !Number.isFinite(position.timestamp) || age < -60_000 || age > 2 * 60 * 1000
        ) return;
        if (!best || accuracy < best.coords.accuracy) best = position;
        onProgress(best.coords.accuracy);
        if (best.coords.accuracy <= GOOD_ENOUGH_ACCURACY_METERS) finish(() => resolve(best));
      },
      (error) => finish(() => (best ? resolve(best) : reject(error))),
      { enableHighAccuracy: true, timeout: MAX_LOCATION_WAIT_MS, maximumAge: 0 }
    );
    timer = setTimeout(
      () => finish(() => (best ? resolve(best) : reject({ code: 3 }))),
      MAX_LOCATION_WAIT_MS
    );
  });
}

locationButton.addEventListener("click", async () => {
  if (pendingLocation) {
    clearPendingLocation();
    return;
  }
  if (!navigator.geolocation) {
    showToast("This browser does not support device location.");
    return;
  }

  isLocating = true;
  const requestId = ++locationRequestId;
  locationButton.disabled = true;
  locationButton.querySelector("span").textContent = "Finding location...";
  locationStatus.textContent = "Waiting for your device location permission...";
  let position;
  try {
    position = await captureBestPosition((accuracy) => {
      if (requestId === locationRequestId) {
        locationStatus.textContent = `Improving your location fix... currently ±${Math.round(accuracy)} m.`;
      }
    });
  } catch (error) {
    if (requestId !== locationRequestId) return;
    isLocating = false;
    locationButton.disabled = isSending || isAuditing;
    locationButton.setAttribute("aria-label", "Share current location once with DreamLine AI");
    locationButton.querySelector("span").textContent = "Share location";
    locationStatus.textContent = locationErrorMessage(error);
    showToast(locationErrorMessage(error));
    return;
  }
  if (requestId !== locationRequestId) return;
  const { coords } = position;
  isLocating = false;
  pendingLocation = {
    latitude: coords.latitude,
    longitude: coords.longitude,
    accuracy: coords.accuracy,
    timestamp: new Date(position.timestamp).toISOString()
  };
  locationButton.disabled = isSending || isAuditing;
  locationButton.setAttribute("aria-label", "Remove the shared location");
  locationButton.querySelector("span").textContent = "Remove location";
  const qualityNotice = coords.accuracy > STREET_LOOKUP_MAX_ACCURACY_METERS
    ? " This fix is too coarse to name a street; enable precise location/GPS and try again outdoors."
    : coords.accuracy > 100
      ? " Street lookup is possible; nearby-place search requires ±100 m or better."
      : "";
  locationStatus.textContent =
    `Location ready: ${coords.latitude.toFixed(5)}, ${coords.longitude.toFixed(5)} ` +
    `(±${Math.round(coords.accuracy)} m). Sent once with your next message. ` +
    `A "Where am I?" reply includes and saves coordinates; location metadata is not otherwise saved.${qualityNotice}`;
  locationMapLink.href = `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(`${coords.latitude},${coords.longitude}`)}`;
  locationMapLink.hidden = false;
  weatherButton.hidden = false;
  weatherButton.disabled = isSending || isAuditing;
  forecastButton.hidden = false;
  forecastButton.disabled = isSending || isAuditing;
  reverseGeocodeButton.hidden = false;
  reverseGeocodeButton.disabled = isSending || isAuditing;
  weatherStatus.hidden = false;
  weatherStatus.textContent = "Weather is optional. Click Check local weather to send approximate coordinates to OpenWeather; they are not saved.";
  $("#nearby-category-label").hidden = false;
  nearbyCategory.hidden = false;
  $("#nearby-radius-label").hidden = false;
  nearbyRadius.hidden = false;
  nearbyButton.hidden = false;
  nearbyButton.disabled = isSending || isAuditing;
  nearbyResults.hidden = true;
});

weatherButton.addEventListener("click", async () => {
  if (!pendingLocation || isWeatherLoading || isSending || isAuditing) return;
  const requestId = ++weatherRequestId;
  const controller = new AbortController();
  weatherController = controller;
  isWeatherLoading = true;
  weatherButton.disabled = true;
  weatherButton.textContent = "Checking weather...";
  weatherStatus.hidden = false;
  weatherStatus.textContent = "Sending rounded coordinates to OpenWeather for current conditions...";

  try {
    const weather = await api("/location/weather", {
      method: "POST",
      body: {
        latitude: pendingLocation.latitude,
        longitude: pendingLocation.longitude
      },
      signal: controller.signal
    });
    if (requestId !== weatherRequestId || !pendingLocation) return;
    const place = [weather.location, weather.countryCode].filter(Boolean).join(", ");
    const observed = new Date(weather.observedAt).toLocaleString();
    weatherStatus.textContent =
      `${place}: ${weather.condition}, ${weather.temperatureC.toFixed(1)}°C ` +
      `(feels like ${weather.feelsLikeC.toFixed(1)}°C); humidity ${Math.round(weather.humidityPercent)}%; ` +
      `wind ${weather.windSpeedMetersPerSecond.toFixed(1)} m/s. Observed ${observed}.`;
  } catch (error) {
    if (requestId !== weatherRequestId || error.name === "AbortError") return;
    weatherStatus.textContent = error.message;
    showToast(error.message);
  } finally {
    if (requestId === weatherRequestId) {
      weatherController = null;
      isWeatherLoading = false;
      weatherButton.disabled = isSending || isAuditing || !pendingLocation;
      weatherButton.textContent = "Check local weather";
    }
  }
});

forecastButton.addEventListener("click", async () => {
  if (!pendingLocation || isForecastLoading || isSending || isAuditing) return;
  isForecastLoading = true;
  forecastButton.disabled = true;
  forecastButton.textContent = "Loading forecast...";
  weatherStatus.hidden = false;
  weatherStatus.textContent = "Sending rounded coordinates to OpenWeather for a 24-hour forecast...";
  try {
    const forecast = await api("/location/forecast", {
      method: "POST",
      body: {
        latitude: pendingLocation.latitude,
        longitude: pendingLocation.longitude
      }
    });
    if (!pendingLocation) return;
    const place = [forecast.location, forecast.countryCode].filter(Boolean).join(", ");
    const periods = forecast.periods.slice(0, 8).map((period) =>
      `${new Date(period.at).toLocaleString([], { weekday: "short", hour: "numeric" })}: ${period.condition}, ${period.temperatureC.toFixed(1)} C`
    );
    weatherStatus.textContent = `${place ? `${place}: ` : ""}${periods.join(" · ")}`;
  } catch (error) {
    weatherStatus.textContent = error.message;
    showToast(error.message);
  } finally {
    isForecastLoading = false;
    forecastButton.disabled = isSending || isAuditing || !pendingLocation;
    forecastButton.textContent = "24-hour forecast";
  }
});

reverseGeocodeButton.addEventListener("click", async () => {
  if (!pendingLocation || isReverseGeocodeLoading || isSending || isAuditing) return;
  isReverseGeocodeLoading = true;
  reverseGeocodeButton.disabled = true;
  reverseGeocodeButton.textContent = "Finding place...";
  weatherStatus.hidden = false;
  weatherStatus.textContent = "Looking up the best mapped street or area result for your shared location...";
  try {
    const place = await api("/location/reverse-geocode", {
      method: "POST",
      body: {
        latitude: pendingLocation.latitude,
        longitude: pendingLocation.longitude,
        precise: pendingLocation.accuracy <= STREET_LOOKUP_MAX_ACCURACY_METERS
      }
    });
    if (!pendingLocation) return;
    weatherStatus.textContent = `${place.label}. ${place.attribution}`;
  } catch (error) {
    weatherStatus.textContent = error.message;
    showToast(error.message);
  } finally {
    isReverseGeocodeLoading = false;
    reverseGeocodeButton.disabled = isSending || isAuditing || !pendingLocation;
    reverseGeocodeButton.textContent = "Find my street";
  }
});

function safeProviderLink(value, expectedHost) {
  try {
    const url = new URL(value);
    return url.protocol === "https:" && url.hostname === expectedHost ? url.href : null;
  } catch {
    return null;
  }
}

function renderNearbyResults(data) {
  nearbyResults.replaceChildren();
  nearbyResults.hidden = false;

  const heading = document.createElement("strong");
  heading.textContent = data.results.length
    ? `${data.results.length} nearby result${data.results.length === 1 ? "" : "s"} within ${(data.radiusMeters / 1000).toFixed(data.radiusMeters % 1000 ? 1 : 0)} km`
    : `No named places found within ${(data.radiusMeters / 1000).toFixed(data.radiusMeters % 1000 ? 1 : 0)} km`;
  nearbyResults.append(heading);

  for (const result of data.results) {
    const row = document.createElement("div");
    row.className = "nearby-result";
    const name = document.createElement("span");
    name.textContent = `${result.name} · about ${result.distanceMeters} m`;
    row.append(name);

    if (result.address) {
      const address = document.createElement("span");
      address.textContent = result.address;
      row.append(address);
    }
    if (result.phone) {
      const phone = document.createElement("span");
      phone.textContent = result.phone;
      row.append(phone);
    }
    if (result.openingHours) {
      const hours = document.createElement("span");
      hours.textContent = result.openingHours;
      row.append(hours);
    }

    let websiteUrl = null;
    if (result.website) {
      try {
        const url = new URL(result.website);
        if (url.protocol === "https:" && !url.username && !url.password) websiteUrl = url.href;
      } catch {}
    }
    if (websiteUrl) {
      const website = document.createElement("a");
      website.href = websiteUrl;
      website.target = "_blank";
      website.rel = "noopener noreferrer";
      website.textContent = "Website";
      row.append(website);
    }

    const mapUrl = safeProviderLink(result.openStreetMapUrl, "www.openstreetmap.org");
    if (mapUrl) {
      const mapLink = document.createElement("a");
      mapLink.href = mapUrl;
      mapLink.target = "_blank";
      mapLink.rel = "noopener noreferrer";
      mapLink.textContent = "OpenStreetMap";
      row.append(mapLink);
    }

    const directionsUrl = safeProviderLink(result.directionsUrl, "www.google.com");
    if (directionsUrl) {
      const directionsLink = document.createElement("a");
      directionsLink.href = directionsUrl;
      directionsLink.target = "_blank";
      directionsLink.rel = "noopener noreferrer";
      directionsLink.textContent = "Directions (Google Maps)";
      row.append(directionsLink);
    }
    nearbyResults.append(row);
  }

  const attribution = document.createElement("a");
  attribution.className = "nearby-attribution";
  attribution.href = safeProviderLink(data.attributionUrl, "www.openstreetmap.org") || "https://www.openstreetmap.org/copyright";
  attribution.target = "_blank";
  attribution.rel = "noopener noreferrer";
  attribution.textContent = data.attribution || "© OpenStreetMap contributors";
  nearbyResults.append(attribution);

  const privacy = document.createElement("span");
  privacy.textContent = "Directions open Google Maps; clicking sends the selected place coordinates to Google.";
  nearbyResults.append(privacy);
}

nearbyButton.addEventListener("click", async () => {
  if (!pendingLocation || isNearbyLoading || isSending || isAuditing) return;
  const requestId = ++nearbyRequestId;
  const controller = new AbortController();
  nearbyController = controller;
  isNearbyLoading = true;
  nearbyButton.disabled = true;
  nearbyCategory.disabled = true;
  nearbyRadius.disabled = true;
  nearbyButton.textContent = "Searching nearby...";
  nearbyResults.hidden = false;
  nearbyResults.textContent = "Searching nearby places using your approximate location...";

  try {
    const data = await api("/location/nearby", {
      method: "POST",
      body: {
        latitude: pendingLocation.latitude,
        longitude: pendingLocation.longitude,
        accuracy: pendingLocation.accuracy,
        timestamp: pendingLocation.timestamp,
        category: nearbyCategory.value,
        radiusMeters: Number(nearbyRadius.value)
      },
      signal: controller.signal
    });
    if (requestId !== nearbyRequestId || !pendingLocation) return;
    renderNearbyResults(data);
  } catch (error) {
    if (requestId !== nearbyRequestId || error.name === "AbortError") return;
    nearbyResults.hidden = false;
    nearbyResults.textContent = error.message;
    showToast(error.message);
  } finally {
    if (requestId === nearbyRequestId) {
      nearbyController = null;
      isNearbyLoading = false;
      nearbyButton.disabled = isSending || isAuditing || !pendingLocation;
      nearbyCategory.disabled = isSending || isAuditing;
      nearbyRadius.disabled = isSending || isAuditing;
      nearbyButton.textContent = "Find nearby places";
    }
  }
});

function resizeComposer() {
  messageInput.style.height = "auto";
  messageInput.style.height = `${Math.min(messageInput.scrollHeight, 180)}px`;
}

function signOut() {
  clearPendingLocation();
  clearChatAttachments();
  setResearchEnabled(false);
  sessionStorage.removeItem(TOKEN_KEY);
  token = null;
  currentUser = null;
  currentConversationId = null;
  messageList.replaceChildren();
  historyList.replaceChildren();
  setAuthMode("login");
  showAuth();
}

$("#login-tab").addEventListener("click", () => setAuthMode("login"));
$("#register-tab").addEventListener("click", () => setAuthMode("register"));
$("#sign-out").addEventListener("click", signOut);
$("#new-chat").addEventListener("click", () => {
  clearChat();
  $("#sidebar").classList.remove("open");
  messageInput.focus();
});
$("#mobile-menu").addEventListener("click", () => $("#sidebar").classList.toggle("open"));
$("#add-activity").addEventListener("click", openActivityDialog);
$("#activity-cancel").addEventListener("click", () => activityDialog.close());
activityForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  const submit = activityForm.querySelector('button[type="submit"]');
  submit.disabled = true;
  try {
    await api(editingActivityId ? `/activities/${encodeURIComponent(editingActivityId)}` : "/activities", {
      method: editingActivityId ? "PATCH" : "POST",
      body: {
        title: $("#activity-title").value,
        notes: $("#activity-notes").value,
        status: $("#activity-status").value
      }
    });
    activityDialog.close();
    editingActivityId = null;
    await loadActivities();
  } catch (error) {
    showToast(error.message);
  } finally {
    submit.disabled = false;
  }
});
researchButton.addEventListener("click", () => setResearchEnabled(!researchEnabled));
researchAutoToggle.addEventListener("change", () => setAutoResearchEnabled(researchAutoToggle.checked));
document.querySelectorAll(".suggestion").forEach((button) => {
  button.addEventListener("click", () => {
    messageInput.value = button.dataset.prompt || "";
    resizeComposer();
    messageInput.focus();
  });
});
messageInput.addEventListener("input", resizeComposer);
messageInput.addEventListener("keydown", (event) => {
  if (event.key === "Enter" && !event.shiftKey) {
    event.preventDefault();
    $("#composer").requestSubmit();
  }
});
$("#composer").addEventListener("submit", (event) => {
  event.preventDefault();
  void sendMessage(messageInput.value);
});
imageGenerationButton.addEventListener("click", () => void generateImageFromPrompt());
chatAttachmentButton.addEventListener("click", () => chatAttachmentInput.click());
chatAttachmentInput.addEventListener("change", () => {
  addChatAttachments(chatAttachmentInput.files || []);
  chatAttachmentInput.value = "";
});
projectUploadButton.addEventListener("click", () => projectFileInput.click());
projectFileInput.addEventListener("change", () => {
  const file = projectFileInput.files?.[0];
  if (file) void auditProject(file);
});

window.addEventListener("online", refreshDatabaseStatus);
window.addEventListener("focus", refreshDatabaseStatus);
window.setInterval(() => {
  if (!document.hidden) void refreshDatabaseStatus();
}, 15000);
void refreshDatabaseStatus();

authForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  authError.hidden = true;
  authSubmit.disabled = true;
  authSubmit.textContent = authMode === "register" ? "Creating account..." : "Signing in...";
  try {
    const body = {
      email: emailInput.value.trim(),
      password: passwordInput.value
    };
    if (authMode === "register") body.displayName = displayNameInput.value.trim();
    const result = await api(`/auth/${authMode}`, { method: "POST", body });
    token = result.accessToken;
    sessionStorage.setItem(TOKEN_KEY, token);
    setProfile(result.user);
    passwordInput.value = "";
    showChat();
    await Promise.all([loadConversations(), loadActivities(), loadResearchStatus()]);
  } catch (error) {
    authError.textContent = error.message;
    authError.hidden = false;
  } finally {
    authSubmit.disabled = false;
    authSubmit.textContent = authMode === "register" ? "Create account" : "Sign in";
  }
});

async function boot() {
  if (!token) {
    showAuth();
    return;
  }
  try {
    const profile = await api("/auth/me");
    setProfile(profile.user);
    showChat();
    await Promise.all([loadConversations(), loadActivities(), loadResearchStatus()]);
  } catch {
    if (token) {
      sessionStorage.removeItem(TOKEN_KEY);
      token = null;
    }
    showAuth();
  }
}

boot();
