const API_URL = import.meta.env.VITE_ACMUN_API_URL + "/api";

/* ==========================================================
   STATE
========================================================== */

let registrations = [];
let currentRegistration = null;
let authToken = null;

/*
 * ACCESS LEVELS
 *  1 = View only
 *  2 = Can view + send payment emails ("send payment email and stuff like that")
 *  3 = Can view + send + EDIT / CHANGE everything (save, complete, confirm payment)
 *
 * The level is read from the signed-in user's token. The backend decides
 * the real level — see loadAccessLevel() below and the backend snippet
 * in backend/access-levels.snippet.js. The browser only uses the level
 * to show/hide controls; the server must still enforce it (403s).
 */
let accessLevel = 1;
let paymentMethods = [];
let selectedPaymentMethodId = null;
let visibleRegistrations = [];
let selectedRegistrationId = null;

/*
 * LOCAL DRAFT CACHE
 * Every keystroke in the sheet is saved to localStorage under
 * DRAFT_CACHE_KEY (per registration id) so edits survive a refresh
 * and are kept in the browser until the window/tab is closed.
 * NOTHING is sent to the server until "Save All Changes" is pressed
 * (or a payment action button on a row is used).
 */
const DRAFT_CACHE_KEY = "acmun_sheet_drafts_v1";
let sheetDrafts = {}; // { [registrationId]: { fields: {...}, delegates: { [delegateId]: {...} }, updatedAt } }

/* ==========================================================
   API HELPER
========================================================== */

// This admin panel uses the backend API directly. Do not require a
// Supabase browser session here unless the frontend has been configured
// to use Supabase authentication.
async function apiRequest(endpoint, options = {}) {
    const response = await fetch(`${API_URL}${endpoint}`, {
        ...options,
        headers: {
            ...(options.body ? { "Content-Type": "application/json" } : {}),
            ...(sessionStorage.getItem("acmun_access_token")
                ? { "Authorization": `Bearer ${sessionStorage.getItem("acmun_access_token")}` }
                : {}),
            ...(options.headers || {})
        }
    });

    const contentType = response.headers.get("content-type") || "";
    const result = contentType.includes("application/json")
        ? await response.json()
        : { error: await response.text() };

    if (!response.ok) {
        throw new Error(result.error || result.message || `Request failed (${response.status}). Check the backend API URL and server logs.`);
    }

    return result;
}

/* ==========================================================
   ACCESS LEVEL
========================================================== */

function normalizeAccessLevel(value) {
    const level = Number(value);
    if (level >= 3) return 3;
    if (level >= 2) return 2;
    return 1;
}

function canSendPaymentEmail() {
    return accessLevel >= 2;
}

function canEdit() {
    return accessLevel >= 3;
}

// Level 2+ may change the Payment & Status fields (amount, status, deadline).
function canEditPayment() {
    return accessLevel >= 2;
}

function accessLevelLabel(level = accessLevel) {
    if (level >= 3) return "Level 3 — Full edit";
    if (level >= 2) return "Level 2 — Send payment email";
    return "Level 1 — View only";
}

/*
 * Where the level comes from (first match wins):
 *  1. GET /api/me  -> { accessLevel } / { access_level } / { user: { access_level } }
 *  2. sessionStorage "acmun_access_level" (saved at login from the login response)
 *  3. the "access_level" / "accessLevel" claim inside the JWT itself
 * If none are available we default to Level 1 (view only) — safe by default.
 */
async function loadAccessLevel() {
    // 1) Ask the backend who this user is.
    try {
        const me = await apiRequest("/me");
        const level =
            me?.accessLevel ?? me?.access_level ??
            me?.user?.accessLevel ?? me?.user?.access_level ??
            me?.data?.accessLevel ?? me?.data?.access_level;
        if (level != null) {
            accessLevel = normalizeAccessLevel(level);
            sessionStorage.setItem("acmun_access_level", String(accessLevel));
            applyAccessLevel();
            return;
        }
    } catch (error) {
        // No /api/me endpoint yet (or offline) — fall through to stored/JWT level.
        console.info("Access level: /api/me not available, using stored token level.", error.message);
    }

    // 2) Level saved at login time.
    const stored = sessionStorage.getItem("acmun_access_level");
    if (stored) {
        accessLevel = normalizeAccessLevel(stored);
        applyAccessLevel();
        return;
    }

    // 3) Level claim inside the JWT (no signature check — display only;
    //    the server verifies the token on every request).
    const fromToken = accessLevelFromJwt(sessionStorage.getItem("acmun_access_token"));
    if (fromToken != null) {
        accessLevel = fromToken;
        applyAccessLevel();
        return;
    }

    // Nothing found: default to view-only (Level 1). The real level
    // comes from your login / GET /api/me — no demo switch in production.
    accessLevel = 1;
    applyAccessLevel();
}

function accessLevelFromJwt(token) {
    if (!token || typeof token !== "string") return null;
    try {
        const parts = token.split(".");
        if (parts.length !== 3) return null;
        const payload = JSON.parse(
            decodeURIComponent(
                parts[1].replace(/-/g, "+").replace(/_/g, "/")
                    .replace(/=+$/, (m) => m) // keep padding tolerant below
                    .padEnd(Math.ceil(parts[1].length / 4) * 4, "=")
            )
        );
        const level = payload.access_level ?? payload.accessLevel ?? payload.level;
        return level == null ? null : normalizeAccessLevel(level);
    } catch {
        return null;
    }
}

function applyAccessLevel() {
    // Everything is always visible; access is enforced silently.
    // Level 2+: can use all four buttons + edit Payment & Status fields.
    // Level 3: can also edit every other field.
    const editor = document.querySelector("#teamModal .editor");
    const send = canSendPaymentEmail();
    const edit = canEdit();

    if (editor) editor.classList.toggle("readonly", !edit);

    const paymentFields = new Set(["money", "status", "deadline"]);
    document.querySelectorAll("#teamModal .editor input, #teamModal .editor select, #teamModal .editor textarea")
        .forEach((el) => {
            el.disabled = paymentFields.has(el.id) ? !send : !edit;
        });

    // Sheet cells: payment cells follow the lower tier, the rest Level 3.
    document.querySelectorAll("#teamGridBody .cell-input").forEach((el) => {
        const field = el.dataset.field || "";
        const isPaymentField = paymentFields.has(field);
        el.disabled = isPaymentField ? !send : !edit;
    });

    const exportBtn = document.getElementById("exportCsvButton");
    if (exportBtn) exportBtn.hidden = accessLevel < 2;
}

/* ==========================================================
   INITIAL LOAD
========================================================== */

async function checkAdminAccess() {
    // Admin authentication is enforced by the backend using the bearer token.
    await loadAccessLevel();
    await loadRegistrations();
    // Payment methods are loaded lazily when the picker opens, but warm
    // the cache now so the picker opens instantly.
    loadPaymentMethods().catch(() => { /* picker will retry and show the error */ });
}

/* ==========================================================
   LOAD REGISTRATIONS
========================================================== */

async function loadRegistrations() {
    loadSheetDrafts();
    try {
        const result = await apiRequest("/registrations");

        // Support the common API response shapes: an array directly,
        // { registrations: [...] }, or { data: [...] }.
        registrations = Array.isArray(result)
            ? result
            : Array.isArray(result.registrations)
                ? result.registrations
                : Array.isArray(result.data)
                    ? result.data
                    : Array.isArray(result.data?.registrations)
                        ? result.data.registrations
                        : [];

        renderTeams();
        updateStats();
    } catch (error) {
        console.error("Load error:", error);
        alert(error.message || "Unable to load registrations.");
    }
}

/* ==========================================================
   STATS
========================================================== */

function updateStats() {
    document.getElementById("totalTeams").textContent = registrations.length;

    document.getElementById("pendingTeams").textContent =
        registrations.filter(registration => registration.status !== "Completed").length;

    document.getElementById("completedTeams").textContent =
        registrations.filter(registration => registration.status === "Completed").length;
}

/* ==========================================================
   RENDER TEAMS — EXCEL-STYLE SHEET
   One row per team, row-number gutter, banded rows, sticky header.
   Row click opens the team (same behaviour as the old cards).
========================================================== */

function renderTeams(filtered = registrations) {
    visibleRegistrations = filtered;
    const body = document.getElementById("teamGridBody");

    if (!body) {
        const grid = document.getElementById("teamGrid");
        if (grid) grid.innerHTML = `<div class="empty">No registrations found.</div>`;
        return;
    }

    if (!filtered.length) {
        body.innerHTML = `<tr class="sheet-empty"><td colspan="21">No registrations found.</td></tr>`;
        updateSheetStatus();
        return;
    }

    // Merge server rows with the local draft cache (unsaved edits win).
    const rows = filtered.map((registration) => mergeDraft(registration));

    body.innerHTML = rows.map((registration, index) => {
        const status = registration.status || "Pending";
        const statusClass = status === "Completed" ? "completed" : "pending";
        const dirty = isRegistrationDirty(registration.id);
        const delegates = Array.isArray(registration.delegates) ? registration.delegates : [];
        const delegateCount = registration.number_of_delegates ?? delegates.length;

        const mainRow = `
        <tr class="team-row${dirty ? " row-dirty" : ""}" data-id="${escapeAttribute(registration.id)}">
            <td class="row-num">${index + 1}</td>
            <td>${String(index + 1).padStart(2, "0")}</td>
            ${cellInput(registration, "delegation_name", "cell-delegation")}
            ${cellInput(registration, "institution_name")}
            ${cellInput(registration, "institution_city")}
            ${cellInput(registration, "institution_country")}
            ${cellInput(registration, "head_delegate_name")}
            ${cellInput(registration, "head_delegate_committee")}
            ${cellInput(registration, "head_delegate_email")}
            ${cellInput(registration, "head_delegate_phone")}
            ${cellInput(registration, "staff_advisor_name")}
            ${cellInput(registration, "staff_advisor_email")}
            ${cellInput(registration, "staff_advisor_phone")}
            <td>${delegateCount}</td>
            ${cellInput(registration, "country_preference_1")}
            ${cellInput(registration, "country_preference_2")}
            ${cellInput(registration, "money", "cell-payment", "number")}
            <td><select class="cell-input" data-field="status" data-reg-id="${escapeAttribute(registration.id)}">
                ${["Pending", "Payment Pending", "Confirmed", "Completed"].map(s =>
                    `<option value="${s}"${s === status ? " selected" : ""}>${s}</option>`).join("")}
            </select></td>
            ${cellInput(registration, "deadline", "", "datetime-local", deadlineToLocal(registration.deadline))}
            <td>${formatDate(registration.created_at)}</td>
            <td class="cell-actions">
                <button type="button" class="mini-btn" data-action="open" data-reg-id="${escapeAttribute(registration.id)}">Open</button>
                <button type="button" class="mini-btn primary" data-action="send-payment" data-reg-id="${escapeAttribute(registration.id)}">Send Payment Email</button>
                <button type="button" class="mini-btn" data-action="confirm-payment" data-reg-id="${escapeAttribute(registration.id)}">Confirm Payment</button>
            </td>
        </tr>`;

        const delegateRows = delegates.map((delegate, dIndex) => `
        <tr class="delegate-row" data-id="${escapeAttribute(registration.id)}">
            <td class="row-num" title="Delegate">↳</td>
            <td>D${dIndex + 1}</td>
            <td colspan="2">${cellInput(registration, "delegate_name", "", "text", delegate.delegate_name || "", delegate.id)}</td>
            <td colspan="4">${cellInput(registration, "delegate_committee", "", "text", delegate.delegate_committee || "", delegate.id)}</td>
            <td colspan="3">${cellInput(registration, "delegate_email", "", "text", delegate.delegate_email || "", delegate.id)}</td>
            <td colspan="2">${cellInput(registration, "delegate_phone", "", "text", delegate.delegate_phone || "", delegate.id)}</td>
            <td colspan="7" style="color:#82919a;">Allotment: ${cellInput(registration, "allotment", "", "text", delegate.allotment || "", delegate.id)}</td>
        </tr>`).join("");

        return mainRow + delegateRows;
    }).join("");

    applyAccessLevel();
    bindSheetEvents(body);
    updateSheetStatus();
}

function cellInput(registration, field, cls = "", type = "text", valueOverride = null, delegateId = null) {
    const value = valueOverride !== null ? valueOverride : (registration[field] ?? "");
    const dirty = isCellDirty(registration.id, field, delegateId);
    const typeAttr = type === "number" ? ` type="number" min="0" step="0.01"` : ` type="${type}"`;
    return `<td class="${cls}${dirty ? " cell-dirty" : ""}"><input class="cell-input"${typeAttr} data-field="${escapeAttribute(field)}" data-reg-id="${escapeAttribute(registration.id)}"${delegateId ? ` data-delegate-id="${escapeAttribute(delegateId)}"` : ""} value="${escapeAttribute(value)}"></td>`;
}

function bindSheetEvents(body) {
    // Typing in any cell writes to the LOCAL draft cache only.
    body.querySelectorAll(".cell-input").forEach((input) => {
        input.addEventListener("input", () => {
            const regId = input.dataset.regId;
            const field = input.dataset.field;
            const delegateId = input.dataset.delegateId || null;
            setDraftValue(regId, field, input.value, delegateId);
            const td = input.closest("td");
            if (td) td.classList.toggle("cell-dirty", isCellDirty(regId, field, delegateId));
            const row = input.closest("tr");
            if (row) row.classList.toggle("row-dirty", isRegistrationDirty(regId));
            updateSheetStatus();
        });
        // Clicking a cell must not trigger row actions.
        input.addEventListener("click", (e) => e.stopPropagation());
    });

    // Row action buttons (Open / Send Payment Email / Confirm Payment).
    body.querySelectorAll("[data-action]").forEach((btn) => {
        btn.addEventListener("click", async (e) => {
            e.stopPropagation();
            const regId = btn.dataset.regId;
            const action = btn.dataset.action;
            if (action === "open") {
                await openTeam(regId);
            } else if (action === "send-payment") {
                await openTeamForPayment(regId);
            } else if (action === "confirm-payment") {
                await confirmPaymentForRow(regId, btn);
            }
        });
    });
}

/* ==========================================================
   LOCAL DRAFT CACHE (browser-only until Save All Changes)
========================================================== */

function loadSheetDrafts() {
    try {
        sheetDrafts = JSON.parse(localStorage.getItem(DRAFT_CACHE_KEY) || "{}") || {};
    } catch {
        sheetDrafts = {};
    }
}

function persistSheetDrafts() {
    try {
        localStorage.setItem(DRAFT_CACHE_KEY, JSON.stringify(sheetDrafts));
    } catch (error) {
        console.warn("Could not save local draft cache:", error);
    }
}

function getDraft(regId) {
    return sheetDrafts[String(regId)] || null;
}

function setDraftValue(regId, field, value, delegateId = null) {
    const key = String(regId);
    if (!sheetDrafts[key]) sheetDrafts[key] = { fields: {}, delegates: {}, updatedAt: null };
    if (delegateId) {
        const dKey = String(delegateId);
        if (!sheetDrafts[key].delegates[dKey]) sheetDrafts[key].delegates[dKey] = {};
        sheetDrafts[key].delegates[dKey][field] = value;
    } else {
        sheetDrafts[key].fields[field] = value;
    }
    sheetDrafts[key].updatedAt = new Date().toISOString();
    persistSheetDrafts();
}

function serverRegistration(id) {
    return registrations.find(r => String(r.id) === String(id)) || null;
}

function isCellDirty(regId, field, delegateId = null) {
    const draft = getDraft(regId);
    if (!draft) return false;
    if (delegateId) {
        const dDraft = draft.delegates?.[String(delegateId)];
        if (!dDraft || !(field in dDraft)) return false;
        const reg = serverRegistration(regId);
        const delegate = (reg?.delegates || []).find(d => String(d.id) === String(delegateId));
        return String(dDraft[field] ?? "") !== String(delegate?.[field] ?? "");
    }
    if (!(field in (draft.fields || {}))) return false;
    const reg = serverRegistration(regId);
    if (!reg) return false;
    if (field === "deadline") {
        const draftLocal = draft.fields[field] || "";
        const serverLocal = deadlineToLocal(reg.deadline);
        return draftLocal !== serverLocal;
    }
    return String(draft.fields[field] ?? "") !== String(reg[field] ?? "");
}

function isRegistrationDirty(regId) {
    const draft = getDraft(regId);
    if (!draft) return false;
    const fields = Object.keys(draft.fields || {});
    if (fields.some(f => isCellDirty(regId, f))) return true;
    return Object.entries(draft.delegates || {}).some(([dId, dFields]) =>
        Object.keys(dFields).some(f => isCellDirty(regId, f, dId)));
}

function dirtyRegistrationIds() {
    return Object.keys(sheetDrafts).filter(id => isRegistrationDirty(id));
}

function mergeDraft(registration) {
    const draft = getDraft(registration.id);
    if (!draft) return registration;
    const merged = { ...registration, ...(draft.fields || {}) };
    if (Array.isArray(registration.delegates)) {
        merged.delegates = registration.delegates.map(delegate => ({
            ...delegate,
            ...(draft.delegates?.[String(delegate.id)] || {})
        }));
    }
    return merged;
}

function clearDraft(regId) {
    delete sheetDrafts[String(regId)];
    persistSheetDrafts();
}

function clearAllDrafts() {
    sheetDrafts = {};
    persistSheetDrafts();
}

function deadlineToLocal(deadline) {
    if (!deadline) return "";
    const date = new Date(deadline);
    if (Number.isNaN(date.getTime())) return "";
    return new Date(date.getTime() - date.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
}

function updateSheetStatus() {
    const statusEl = document.getElementById("sheetStatus");
    const discardBtn = document.getElementById("discardButton");
    const saveBtn = document.getElementById("saveAllButton");
    const dirtyIds = dirtyRegistrationIds();
    const count = dirtyIds.length;

    if (discardBtn) discardBtn.disabled = count === 0;
    if (saveBtn) saveBtn.disabled = count === 0;

    if (statusEl) {
        statusEl.innerHTML = count === 0
            ? "All changes saved"
            : `<span class="unsaved">${count} registration${count === 1 ? "" : "s"} with unsaved changes</span> — stored locally in this browser until you press Save All Changes`;
    }
}

/* ==========================================================
   EXPORT CSV (opens cleanly in Excel)
========================================================== */

function exportVisibleToCsv() {
    const rows = visibleRegistrations.length ? visibleRegistrations : registrations;
    const headers = ["#", "Delegation", "Institution", "Head Delegate", "Delegates", "Payment", "Status", "Registered", "Deadline"];
    const lines = [headers.join(",")];
    rows.forEach((r, i) => {
        const cells = [
            i + 1,
            r.delegation_name || "",
            r.institution_name || "",
            r.head_delegate_name || "",
            r.number_of_delegates ?? "",
            r.money ?? 0,
            r.status || "Pending",
            r.created_at ? new Date(r.created_at).toLocaleString() : "",
            r.deadline ? new Date(r.deadline).toLocaleString() : ""
        ];
        lines.push(cells.map(csvCell).join(","));
    });
    const blob = new Blob(["\ufeff" + lines.join("\r\n")], { type: "text/csv;charset=utf-8;" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = "acmun-registrations.csv";
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
}

function csvCell(value) {
    const s = String(value ?? "");
    return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

/* ==========================================================
   OPEN TEAM
========================================================== */

async function openTeam(id) {
    selectedRegistrationId = id;
    try {
        const result = await apiRequest(`/registrations/${encodeURIComponent(id)}`);
        currentRegistration = result.registration;
        populateEditor();
        applyAccessLevel();
        document.getElementById("teamModal").classList.add("open");
        // Reflect the selection in the sheet without a full reload.
        document.querySelectorAll("#teamGridBody .team-row").forEach(row => {
            row.classList.toggle("selected", String(row.dataset.id) === String(id));
        });
    } catch (error) {
        console.error("Open team error:", error);
        alert(error.message || "Unable to load delegates.");
    }
}

window.openTeam = openTeam;

/* ==========================================================
   POPULATE EDITOR
========================================================== */

function populateEditor() {
    const registration = currentRegistration;

    document.getElementById("modalTitle").textContent = registration.delegation_name || "";
    document.getElementById("modalSubtitle").textContent = registration.institution_name || "";

    /* Advisor */
    setValue("advisorName", registration.staff_advisor_name);
    setValue("advisorEmail", registration.staff_advisor_email);
    setValue("advisorPhone", registration.staff_advisor_phone);

    /* Institution */
    setValue("institutionName", registration.institution_name);
    setValue("institutionCity", registration.institution_city);
    setValue("institutionCountry", registration.institution_country);

    /* Delegation */
    setValue("delegationName", registration.delegation_name);
    setValue("delegateCount", registration.number_of_delegates);

    /* Head Delegate */
    setValue("headName", registration.head_delegate_name);
    setValue("headCommittee", registration.head_delegate_committee);
    setValue("headEmail", registration.head_delegate_email);
    setValue("headPhone", registration.head_delegate_phone);

    /* Countries */
    setValue("country1", registration.country_preference_1);
    setValue("country2", registration.country_preference_2);

    /* Payment */
    setValue("money", registration.money ?? 0);
    setValue("status", registration.status || "Pending");

    /* Deadline */
    if (registration.deadline) {
        const date = new Date(registration.deadline);
        const local = new Date(date.getTime() - (date.getTimezoneOffset() * 60000))
            .toISOString().slice(0, 16);
        setValue("deadline", local);
    } else {
        setValue("deadline", "");
    }

    renderDelegates(registration.delegates || []);
}

/* ==========================================================
   RENDER DELEGATES
========================================================== */

function renderDelegates(delegates) {
    const container = document.getElementById("delegatesEditor");

    container.innerHTML = delegates.map((delegate, index) => `
                <div class="delegate-editor">
                    <h4>Delegate ${index + 1}</h4>
                    <div class="fields">
                        <div class="field">
                            <label>Name</label>
                            <input id="delegate-name-${delegate.id}" value="${escapeAttribute(delegate.delegate_name || "")}">
                        </div>
                        <div class="field">
                            <label>Committee</label>
                            <input id="delegate-committee-${delegate.id}" value="${escapeAttribute(delegate.delegate_committee || "")}">
                        </div>
                        <div class="field">
                            <label>Allotment</label>
                            <input id="delegate-allotment-${delegate.id}" placeholder="e.g. Pakistan" value="${escapeAttribute(delegate.allotment || "")}">
                        </div>
                        <div class="field">
                            <label>Email</label>
                            <input type="email" id="delegate-email-${delegate.id}" value="${escapeAttribute(delegate.delegate_email || "")}">
                        </div>
                        <div class="field">
                            <label>Phone</label>
                            <input id="delegate-phone-${delegate.id}" value="${escapeAttribute(delegate.delegate_phone || "")}">
                        </div>
                    </div>
                </div>
            `).join("");
}

/* ==========================================================
   COLLECT REGISTRATION DATA
========================================================== */

function collectRegistrationData() {
    return {
        staff_advisor_name: getValue("advisorName"),
        staff_advisor_email: getValue("advisorEmail"),
        staff_advisor_phone: getValue("advisorPhone"),
        institution_name: getValue("institutionName"),
        institution_city: getValue("institutionCity"),
        institution_country: getValue("institutionCountry"),
        delegation_name: getValue("delegationName"),
        number_of_delegates: Number(getValue("delegateCount")),
        head_delegate_name: getValue("headName"),
        head_delegate_committee: getValue("headCommittee"),
        head_delegate_email: getValue("headEmail"),
        head_delegate_phone: getValue("headPhone"),
        country_preference_1: getValue("country1"),
        country_preference_2: getValue("country2"),
        money: Number(getValue("money")) || 0,
        status: getValue("status"),
        deadline: getValue("deadline") ? new Date(getValue("deadline")).toISOString() : null
    };
}

/* ==========================================================
   COLLECT DELEGATE DATA
========================================================== */

function collectDelegateData() {
    if (!currentRegistration || !Array.isArray(currentRegistration.delegates)) {
        return [];
    }

    return currentRegistration.delegates.map(delegate => {
        const id = escapeSelectorValue(delegate.id);
        const nameInput = document.getElementById(`delegate-name-${id}`);
        const committeeInput = document.getElementById(`delegate-committee-${id}`);
        const allotmentInput = document.getElementById(`delegate-allotment-${id}`);
        const emailInput = document.getElementById(`delegate-email-${id}`);
        const phoneInput = document.getElementById(`delegate-phone-${id}`);

        return {
            id: delegate.id,
            delegate_name: nameInput ? nameInput.value.trim() : delegate.delegate_name || "",
            delegate_committee: committeeInput ? committeeInput.value.trim() : delegate.delegate_committee || "",
            allotment: allotmentInput ? allotmentInput.value.trim() : delegate.allotment || "",
            delegate_email: emailInput ? emailInput.value.trim() : delegate.delegate_email || "",
            delegate_phone: phoneInput ? phoneInput.value.trim() : delegate.delegate_phone || ""
        };
    });
}

/* ==========================================================
   SAVE BUTTON
========================================================== */

document.getElementById("saveButton").addEventListener("click", () => saveChanges(false));

/* ==========================================================
   COMPLETE BUTTON
========================================================== */

document.getElementById("completeButton").addEventListener("click", () => saveChanges(true));

/* ==========================================================
   SAVE CHANGES
========================================================== */

async function saveChanges(complete = false) {
    if (!currentRegistration) return;

    if (!canEditPayment()) {
        showToast("You do not have permission to save these changes.", true);
        return;
    }

    const button = complete
        ? document.getElementById("completeButton")
        : document.getElementById("saveButton");

    // Push modal field values into the local draft cache first, then save
    // through the same path as the sheet's Save All Changes.
    const modalFields = {
        staff_advisor_name: getValue("advisorName"),
        staff_advisor_email: getValue("advisorEmail"),
        staff_advisor_phone: getValue("advisorPhone"),
        institution_name: getValue("institutionName"),
        institution_city: getValue("institutionCity"),
        institution_country: getValue("institutionCountry"),
        delegation_name: getValue("delegationName"),
        number_of_delegates: Number(getValue("delegateCount")),
        head_delegate_name: getValue("headName"),
        head_delegate_committee: getValue("headCommittee"),
        head_delegate_email: getValue("headEmail"),
        head_delegate_phone: getValue("headPhone"),
        country_preference_1: getValue("country1"),
        country_preference_2: getValue("country2"),
        money: Number(getValue("money")) || 0,
        status: complete ? "Completed" : getValue("status"),
        deadline: getValue("deadline") || ""
    };
    Object.entries(modalFields).forEach(([field, value]) =>
        setDraftValue(currentRegistration.id, field, value));
    (currentRegistration.delegates || []).forEach(delegate => {
        const id = delegate.id;
        const read = (elId) => document.getElementById(elId)?.value.trim() ?? "";
        setDraftValue(currentRegistration.id, "delegate_name", read(`delegate-name-${id}`), id);
        setDraftValue(currentRegistration.id, "delegate_committee", read(`delegate-committee-${id}`), id);
        setDraftValue(currentRegistration.id, "allotment", read(`delegate-allotment-${id}`), id);
        setDraftValue(currentRegistration.id, "delegate_email", read(`delegate-email-${id}`), id);
        setDraftValue(currentRegistration.id, "delegate_phone", read(`delegate-phone-${id}`), id);
    });

    button.disabled = true;
    button.textContent = complete ? "Completing..." : "Saving...";

    try {
        const result = await saveRegistrationDraft(currentRegistration.id, complete);
        showToast(complete
            ? "Registration completed and allotment email sent."
            : "Changes saved successfully.");
        closeModal();
        await loadRegistrations();
        return result;
    } catch (error) {
        console.error("SAVE ERROR:", error);
        showToast(error.message || "Unable to save changes.", true);
    } finally {
        button.disabled = false;
        button.textContent = complete ? "Complete Registration ✓" : "Save Changes";
    }
}

/* ==========================================================
   SAVE ONE REGISTRATION FROM ITS DRAFT
   Level 3: full registration + delegates save.
   Level 2: payment fields only (amount / status / deadline).
========================================================== */

async function saveRegistrationDraft(regId, complete = false) {
    const serverReg = serverRegistration(regId);
    const merged = mergeDraft(serverReg || { id: regId });
    const draft = getDraft(regId);

    if (!canEditPayment()) {
        throw new Error("You do not have permission to save these changes.");
    }

    if (!canEdit()) {
        // Payment-only save — nothing else is sent or changed.
        const deadlineValue = merged.deadline || "";
        const result = await apiRequest(
            `/admin/registrations/${encodeURIComponent(regId)}/payment-details`,
            {
                method: "PUT",
                body: JSON.stringify({
                    money: Number(merged.money) || 0,
                    status: complete ? "Completed" : (merged.status || "Pending"),
                    deadline: deadlineValue ? new Date(deadlineValue).toISOString() : null
                })
            }
        );
        clearDraft(regId);
        return result;
    }

    const registration = {
        staff_advisor_name: merged.staff_advisor_name || "",
        staff_advisor_email: merged.staff_advisor_email || "",
        staff_advisor_phone: merged.staff_advisor_phone || "",
        institution_name: merged.institution_name || "",
        institution_city: merged.institution_city || "",
        institution_country: merged.institution_country || "",
        delegation_name: merged.delegation_name || "",
        number_of_delegates: Number(merged.number_of_delegates) || (merged.delegates?.length || 0),
        head_delegate_name: merged.head_delegate_name || "",
        head_delegate_committee: merged.head_delegate_committee || "",
        head_delegate_email: merged.head_delegate_email || "",
        head_delegate_phone: merged.head_delegate_phone || "",
        country_preference_1: merged.country_preference_1 || "",
        country_preference_2: merged.country_preference_2 || "",
        money: Number(merged.money) || 0,
        status: complete ? "Completed" : (merged.status || "Pending"),
        deadline: merged.deadline ? new Date(merged.deadline).toISOString() : null
    };

    const delegates = (merged.delegates || []).map(delegate => ({
        id: delegate.id,
        delegate_name: delegate.delegate_name || "",
        delegate_committee: delegate.delegate_committee || "",
        allotment: delegate.allotment || "",
        delegate_email: delegate.delegate_email || "",
        delegate_phone: delegate.delegate_phone || ""
    }));

    const result = await apiRequest(
        `/admin/registrations/${encodeURIComponent(regId)}`,
        {
            method: "PUT",
            body: JSON.stringify({ registration, delegates, complete })
        }
    );

    clearDraft(regId);
    return result;
}

/* ==========================================================
   SAVE ALL CHANGES (sheet) — writes every local draft to the server
========================================================== */

async function saveAllChanges() {
    const ids = dirtyRegistrationIds();
    if (!ids.length) {
        showToast("No unsaved changes to save.");
        return;
    }
    if (!canEditPayment()) {
        showToast("You do not have permission to save these changes.", true);
        return;
    }

    const btn = document.getElementById("saveAllButton");
    if (btn) { btn.disabled = true; btn.textContent = "Saving…"; }

    let saved = 0;
    const failures = [];

    try {
        for (const id of ids) {
            try {
                await saveRegistrationDraft(id, false);
                saved++;
            } catch (error) {
                console.error("SAVE ALL ERROR for", id, error);
                failures.push(id);
            }
        }

        if (saved) {
            showToast(failures.length
                ? `Saved ${saved} registration(s). ${failures.length} failed — their drafts are still kept locally.`
                : `All changes saved (${saved} registration${saved === 1 ? "" : "s"}).`,
                failures.length > 0);
        } else {
            showToast("Nothing could be saved. Your local drafts are still kept — please try again.", true);
        }
    } finally {
        if (btn) { btn.disabled = false; btn.textContent = "Save All Changes"; }
        await loadRegistrations();
    }
}

/* ==========================================================
   ROW PAYMENT ACTIONS (sheet buttons)
========================================================== */

async function openTeamForPayment(regId) {
    // Load the full registration (with delegates) into currentRegistration
    // so the payment picker + amount/deadline work exactly like the modal.
    await openTeam(regId);
    if (currentRegistration) openPaymentPicker();
}

async function confirmPaymentForRow(regId, btn) {
    await openTeam(regId);
    if (!currentRegistration) return;
    try {
        await sendPaymentCompletedEmail();
    } finally {
        closeModal();
    }
}

/* ==========================================================
   PAYMENT INFORMATION PICKER
   Before sending, the admin must SELECT which payment
   information to send. Options come from the backend:
     GET /api/admin/payment-methods
     -> [{ id, label, method, details, ... }]  (or { paymentMethods: [...] })
   If that endpoint does not exist yet, a single editable
   "Default payment information" option is built from the
   backend snippet defaults so the flow still works.
========================================================== */

async function loadPaymentMethods(force = false) {
    if (paymentMethods.length && !force) return paymentMethods;

    try {
        const result = await apiRequest("/admin/payment-methods");
        const list = Array.isArray(result)
            ? result
            : result.paymentMethods || result.payment_methods || result.data || [];
        if (Array.isArray(list) && list.length) {
            paymentMethods = list.map(normalizePaymentMethod);
            return paymentMethods;
        }
        throw new Error("No payment methods returned.");
    } catch (error) {
        console.info("Payment methods endpoint not available, using defaults:", error.message);
        paymentMethods = DEFAULT_PAYMENT_METHODS.map(normalizePaymentMethod);
        return paymentMethods;
    }
}

const DEFAULT_PAYMENT_METHODS = [
    {
        id: "bank-transfer",
        label: "Bank Transfer",
        method: "bank",
        details: "Bank transfer — add your bank name, account title and account number here (or in the backend payment-methods list)."
    },
    {
        id: "cash",
        label: "Cash",
        method: "cash",
        details: "Cash payment — please contact the ACMUN finance team to arrange payment in person."
    }
];

function normalizePaymentMethod(m, index) {
    return {
        id: m.id ?? m._id ?? `method-${index + 1}`,
        label: m.label || m.name || m.title || `Payment method ${index + 1}`,
        method: m.method || m.type || "",
        // Keep the raw object: the backend builds the email from paymentMethodId,
        // and details are only used for the on-screen preview fallback.
        details: m.details || m.description || m.instructions || "",
        accountName: m.accountName || m.account_name || m.accountTitle || "",
        accountNumber: m.accountNumber || m.account_number || "",
        bankName: m.bankName || m.bank_name || "",
        raw: m
    };
}

function selectedPaymentMethod() {
    return paymentMethods.find(m => String(m.id) === String(selectedPaymentMethodId)) || null;
}

async function openPaymentPicker() {
    if (!currentRegistration) {
        showToast("Please open a registration first.", true);
        return;
    }
    if (!canSendPaymentEmail()) {
        showToast("You do not have permission to send payment emails.", true);
        return;
    }

    const amount = parseFloat(getValue("money"));
    if (!amount || amount <= 0) {
        showToast("Please enter a valid payment amount first.", true);
        return;
    }

    const listEl = document.getElementById("paymentInfoList");
    const previewEl = document.getElementById("paymentEmailPreview");
    const confirmBtn = document.getElementById("confirmSendPaymentButton");
    const subtitle = document.getElementById("pickerSubtitle");

    listEl.innerHTML = `<div class="picker-loading">Loading payment information…</div>`;
    previewEl.textContent = "Select a payment method to preview the email.";
    confirmBtn.disabled = true;
    selectedPaymentMethodId = null;

    document.getElementById("paymentInfoModal").classList.add("open");

    try {
        await loadPaymentMethods();
    } catch (error) {
        listEl.innerHTML = `<div class="picker-loading">Could not load payment information: ${escapeHTML(error.message)}</div>`;
        return;
    }

    if (subtitle) {
        subtitle.textContent = `${currentRegistration.delegation_name || "Delegation"} — PKR ${amount.toLocaleString()}`;
    }

    listEl.innerHTML = paymentMethods.map(m => `
        <label class="picker-option" data-method-id="${escapeAttribute(m.id)}">
            <input type="radio" name="paymentMethod" value="${escapeAttribute(m.id)}">
            <span>
                <span class="opt-title">${escapeHTML(m.label)}</span>
                <span class="opt-sub" style="display:block;">${escapeHTML(paymentMethodSummary(m))}</span>
            </span>
        </label>
    `).join("");

    listEl.querySelectorAll(".picker-option").forEach(option => {
        option.addEventListener("click", () => {
            selectPaymentMethod(option.dataset.methodId);
        });
    });

    // Pre-select the first method so the admin can preview immediately,
    // but they can change it — nothing is sent until they press Send.
    if (paymentMethods.length) selectPaymentMethod(paymentMethods[0].id);
}

function paymentMethodSummary(m) {
    // Backend methods carry rows[] — summarise holder + bank + number from them.
    if (Array.isArray(m.raw?.rows) && m.raw.rows.length) {
        const pick = (needle) => m.raw.rows.find(r => String(r.label || "").toLowerCase().includes(needle))?.value;
        const holder = pick("account holder") || pick("account title") || "";
        const bank = pick("bank name") || pick("bank") || "";
        const num = pick("iban") || pick("account number") || pick("beneficiary customer") || "";
        const parts = [holder, bank, num].filter(Boolean);
        if (parts.length) return parts.join(" · ");
    }
    const parts = [];
    if (m.bankName) parts.push(m.bankName);
    if (m.accountName) parts.push(`Account: ${m.accountName}`);
    if (m.accountNumber) parts.push(String(m.accountNumber));
    if (!parts.length && m.details) parts.push(m.details);
    return parts.join(" · ") || m.method || "Payment information";
}

function selectPaymentMethod(id) {
    selectedPaymentMethodId = id;
    document.querySelectorAll(".picker-option").forEach(option => {
        option.classList.toggle("selected", String(option.dataset.methodId) === String(id));
        const radio = option.querySelector('input[type="radio"]');
        if (radio) radio.checked = String(option.dataset.methodId) === String(id);
    });
    document.getElementById("confirmSendPaymentButton").disabled = false;
    renderPaymentPreview();
}

function renderPaymentPreview() {
    const method = selectedPaymentMethod();
    const previewEl = document.getElementById("paymentEmailPreview");
    if (!method) {
        previewEl.textContent = "Select a payment method to preview the email.";
        return;
    }

    const amount = parseFloat(getValue("money")) || 0;
    const deadlineRaw = getValue("deadline") || currentRegistration?.deadline || "";
    const deadlineText = deadlineRaw ? formatDateTime(deadlineRaw) : "—";
    const reg = currentRegistration || {};

    const lines = [
        `Payment information for ${reg.delegation_name || "your delegation"}`,
        ``,
        `Amount due: PKR ${amount.toLocaleString()}`,
        `Payment deadline: ${deadlineText}`,
        ``,
        `${method.label}:`,
        paymentMethodDetailsText(method),
        ``,
        `Please share your payment receipt with the ACMUN team once paid.`
    ];
    previewEl.textContent = lines.join("\n");
}

function paymentMethodDetailsText(m) {
    if (Array.isArray(m.raw?.rows) && m.raw.rows.length) {
        const rowsText = m.raw.rows.map(r => `${r.label}: ${r.value}`).join("\n");
        return m.raw.details ? `${rowsText}\n${m.raw.details}` : rowsText;
    }
    if (m.raw && (m.raw.details || m.raw.instructions)) return m.raw.details || m.raw.instructions;
    const parts = [];
    if (m.bankName) parts.push(`Bank: ${m.bankName}`);
    if (m.accountName) parts.push(`Account title: ${m.accountName}`);
    if (m.accountNumber) parts.push(`Account number: ${m.accountNumber}`);
    if (m.details) parts.push(m.details);
    return parts.join("\n") || m.label;
}

function closePaymentPicker() {
    document.getElementById("paymentInfoModal")?.classList.remove("open");
}
window.closePaymentPicker = closePaymentPicker;

/* ==========================================================
   SEND PAYMENT EMAIL
   Sends the SELECTED paymentMethodId to the backend; the
   backend (SMTP) includes only that payment info in the email.
========================================================== */

document.getElementById("paymentEmailButton").addEventListener("click", openPaymentPicker);

document.getElementById("confirmSendPaymentButton")?.addEventListener("click", confirmSendPaymentEmail);

async function confirmSendPaymentEmail() {
    if (!currentRegistration) return;

    const method = selectedPaymentMethod();
    if (!method) {
        showToast("Please select which payment information to send.", true);
        return;
    }

    const amount = parseFloat(getValue("money"));
    if (!amount || amount <= 0) {
        showToast("Please enter a valid payment amount first.", true);
        return;
    }

    const button = document.getElementById("confirmSendPaymentButton");
    button.disabled = true;
    button.textContent = "Sending...";

    try {
        const result = await apiRequest(
            `/admin/registrations/${encodeURIComponent(currentRegistration.id)}/payment-email`,
            {
                method: "POST",
                body: JSON.stringify({
                    amount,
                    paymentMethodId: method.id,
                    paymentMethod: method.method || method.label,
                    paymentInfo: method.raw
                })
            }
        );

        closePaymentPicker();
        showToast(result?.message || "Payment email sent successfully.");
    } catch (error) {
        console.error("PAYMENT EMAIL ERROR:", error);
        showToast(error.message || "Unable to send payment email.", true);
    } finally {
        button.disabled = false;
        button.textContent = "Send Payment Email";
    }
}

/* ==========================================================
   PAYMENT COMPLETED CONFIRMATION
========================================================== */

const paymentCompletedButton = document.getElementById("paymentCompletedButton");

if (paymentCompletedButton) {
    paymentCompletedButton.addEventListener("click", sendPaymentCompletedEmail);
}

async function sendPaymentCompletedEmail() {
    if (!currentRegistration) {
        showToast("Please open a registration first.", true);
        return;
    }

    if (!canEditPayment()) {
        showToast("You do not have permission to confirm payments.", true);
        return;
    }

    const button = paymentCompletedButton;
    const amount = Number(getValue("money"));

    if (!Number.isFinite(amount) || amount <= 0) {
        showToast("Please enter a valid payment amount first.", true);
        return;
    }

    if (!window.confirm(`Confirm that PKR ${amount.toLocaleString()} has been received and email the payment confirmation?`)) {
        return;
    }

    if (button) {
        button.disabled = true;
        button.textContent = "Sending...";
    }

    try {
        const result = await apiRequest(
            `/admin/registrations/${encodeURIComponent(currentRegistration.id)}/payment-completed`,
            {
                method: "POST",
                body: JSON.stringify({ amount })
            }
        );

        showToast(result.message || "Payment-completed email sent successfully.");
    } catch (error) {
        console.error("PAYMENT COMPLETED EMAIL ERROR:", error);
        showToast(error.message || "Unable to send payment confirmation.", true);
    } finally {
        if (button) {
            button.disabled = false;
            button.textContent = "Confirm Payment Received";
        }
    }
}

window.sendPaymentCompletedEmail = sendPaymentCompletedEmail;

/* ==========================================================
   SEARCH
========================================================== */

document.getElementById("search").addEventListener("input", function () {
    const query = this.value.toLowerCase().trim();

    const filtered = registrations.filter(registration => {
        return [
            registration.delegation_name,
            registration.institution_name,
            registration.head_delegate_name
        ].some(value => String(value || "").toLowerCase().includes(query));
    });

    renderTeams(filtered);
});

/* ==========================================================
   EXPORT
========================================================== */

document.getElementById("exportCsvButton")?.addEventListener("click", exportVisibleToCsv);

document.getElementById("saveAllButton")?.addEventListener("click", saveAllChanges);

document.getElementById("discardButton")?.addEventListener("click", () => {
    if (!dirtyRegistrationIds().length) return;
    if (!window.confirm("Discard ALL unsaved local changes? This clears the browser draft cache.")) return;
    clearAllDrafts();
    renderTeams(visibleRegistrations.length ? visibleRegistrations : registrations);
    showToast("Local drafts discarded. The sheet now shows the last saved server data.");
});

/* ==========================================================
   MODAL
========================================================== */

function closeModal() {
    document.getElementById("teamModal").classList.remove("open");
    currentRegistration = null;
    selectedRegistrationId = null;
    document.querySelectorAll("#teamGridBody .team-row.selected")
        .forEach(row => row.classList.remove("selected"));
}

window.closeModal = closeModal;

document.getElementById("teamModal").addEventListener("click", event => {
    if (event.target.id === "teamModal") closeModal();
});

document.getElementById("paymentInfoModal")?.addEventListener("click", event => {
    if (event.target.id === "paymentInfoModal") closePaymentPicker();
});

/* ==========================================================
   TOAST (replaces alert for save/send feedback)
========================================================== */

let toastTimer = null;
function showToast(message, isError = false) {
    const toast = document.getElementById("toast");
    if (!toast) {
        if (isError) alert(message);
        return;
    }
    toast.textContent = message;
    toast.classList.toggle("error", Boolean(isError));
    toast.classList.add("show");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => toast.classList.remove("show"), 4500);
}

/* ==========================================================
   HELPERS
========================================================== */

function getValue(id) {
    const element = document.getElementById(id);
    if (!element) return "";
    return element.value.trim();
}

function setValue(id, value) {
    const element = document.getElementById(id);
    if (!element) return;
    element.value = value ?? "";
}

function formatDate(date) {
    if (!date) return "-";
    return new Date(date).toLocaleDateString("en-GB", {
        day: "2-digit",
        month: "short",
        year: "numeric"
    });
}

function formatDateTime(date) {
    if (!date) return "-";
    return new Date(date).toLocaleString("en-GB", {
        day: "2-digit",
        month: "short",
        year: "numeric",
        hour: "2-digit",
        minute: "2-digit"
    });
}

function escapeHTML(value) {
    return String(value ?? "").replace(/[&<>"']/g, character =>
        ({
            "&": "&amp;",
            "<": "&lt;",
            ">": "&gt;",
            '"': "&quot;",
            "'": "&#039;"
        })[character]
    );
}

function escapeAttribute(value) {
    return escapeHTML(value);
}

/*
 * Keeps IDs consistent when retrieving DOM elements.
 */
function escapeSelectorValue(value) {
    return String(value ?? "");
}

checkAdminAccess();
