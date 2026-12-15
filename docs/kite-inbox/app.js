/* Inbox prototype: list or mailboxes side by side, reader, folders, search, compose. No backend. */
(function () {
  "use strict";

  var D = window.KITE_DATA;
  var NOW = new Date(D.now);
  var $ = function (id) { return document.getElementById(id); };

  var state = {
    folder: "inbox",
    mailbox: "all",
    query: "",
    cursor: null,   // id of the row that holds keyboard focus
    openId: null,   // id of the conversation shown in the reader
    loading: true,
    expanded: {},   // message keys the reader shows in full
    compose: null,  // { replyTo: threadId | null, draftId: threadId | null }
    lastChecked: "10:05",
    layout: "list"  // "list": one list. "lanes": one lane per mailbox, side by side.
  };

  var els = {
    app: $("app"), rail: $("rail"), scrim: $("scrim"), menuBtn: $("menuBtn"),
    folderNav: $("folderNav"), mailboxNav: $("mailboxNav"),
    q: $("q"), list: $("list"), lanes: $("lanes"), empty: $("empty"), title: $("listTitle"), meta: $("listMeta"),
    reader: $("reader"), compose: $("compose"), form: $("composeForm"),
    cFrom: $("cFrom"), cTo: $("cTo"), cSubject: $("cSubject"), cBody: $("cBody"), cToErr: $("cToErr"),
    toast: $("toast"), toastText: $("toastText"), toastUndo: $("toastUndo"), help: $("help")
  };

  var FOLDER_ICON = { inbox: "inbox", starred: "star", snoozed: "clock", sent: "send", drafts: "draft", archive: "archive", spam: "spam", trash: "trash" };
  var EMPTY_COPY = {
    inbox: ["Inbox is clear", "New mail for the mailboxes you chose appears here."],
    starred: ["No starred mail", "Press S on a message, or use its star, to keep it here."],
    snoozed: ["Nothing is snoozed", "Snooze a message to move it out of the Inbox until tomorrow at 09:00."],
    sent: ["No sent mail", "Messages you send from these mailboxes are kept here."],
    drafts: ["No drafts", "Close a message you are writing and it is kept here until you send or discard it."],
    archive: ["Archive is empty", "Press E to archive a message. It leaves the Inbox and stays searchable."],
    spam: ["No spam", "Mail the filter holds back waits here."],
    trash: ["Trash is empty", "Press # or use Delete to move a message here. Until then there is nothing to restore."]
  };

  /* ---------- helpers ---------- */

  function esc(s) {
    return String(s).replace(/[&<>"']/g, function (c) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
    });
  }
  function icon(name, cls) {
    return '<svg class="icon' + (cls ? " " + cls : "") + '" aria-hidden="true"><use href="#i-' + name + '"/></svg>';
  }
  function byId(id) { return D.threads.filter(function (t) { return t.id === id; })[0] || null; }
  function mailbox(id) { return D.mailboxes.filter(function (b) { return b.id === id; })[0]; }
  function last(t) { return t.messages[t.messages.length - 1]; }
  function unreadCount(t) { return t.messages.filter(function (x) { return x.unread; }).length; }
  function isNarrow() { return window.matchMedia("(max-width: 699px)").matches; }
  /* One region at a time: always on a phone, and below 1200 px when the mailboxes stand side by side. */
  function singlePane() { return isNarrow() || (state.layout === "lanes" && window.matchMedia("(max-width: 1199px)").matches); }
  function listRoot() { return state.layout === "lanes" ? els.lanes : els.list; }
  function boxIndex(id) { return D.mailboxes.map(function (b) { return b.id; }).indexOf(id); }
  function drawerMode() { return window.matchMedia("(max-width: 899px)").matches; }

  var DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
  var MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  function pad(n) { return n < 10 ? "0" + n : "" + n; }
  function shortDate(iso) {
    var d = new Date(iso);
    var days = Math.floor((new Date(NOW.getFullYear(), NOW.getMonth(), NOW.getDate()) - new Date(d.getFullYear(), d.getMonth(), d.getDate())) / 864e5);
    if (days <= 0) { return pad(d.getHours()) + ":" + pad(d.getMinutes()); }
    if (days < 7) { return DAYS[d.getDay()]; }
    return d.getDate() + " " + MONTHS[d.getMonth()];
  }
  function fullDate(iso) {
    var d = new Date(iso);
    return DAYS[d.getDay()] + " " + d.getDate() + " " + MONTHS[d.getMonth()] + " " + d.getFullYear() + ", " + pad(d.getHours()) + ":" + pad(d.getMinutes());
  }

  /* The read mark: a disc filled by the unread share of the conversation, in eighths. */
  function mark(unread, total) {
    var body = '<circle cx="8" cy="8" r="6"/>';
    if (unread >= total && total > 0) {
      body = '<circle class="mark-fill" cx="8" cy="8" r="6"/>';
    } else if (unread > 0) {
      var eighths = Math.max(1, Math.min(7, Math.round((unread / total) * 8)));
      var a = (eighths / 8) * Math.PI * 2;
      var x = (8 + 6 * Math.sin(a)).toFixed(2), y = (8 - 6 * Math.cos(a)).toFixed(2);
      body += '<path class="mark-fill" d="M8 8V2A6 6 0 ' + (eighths > 4 ? 1 : 0) + " 1 " + x + " " + y + 'Z"/>';
    }
    return '<svg class="mark" viewBox="0 0 16 16" aria-hidden="true">' + body + "</svg>";
  }
  function markLabel(unread, total) {
    if (!unread) { return "Read."; }
    if (total === 1 || unread === total) { return "Unread."; }
    return unread + " of " + total + " unread.";
  }

  function boxTag(id, full) {
    var b = mailbox(id);
    return '<span class="box box-' + b.tone + '"><i class="box-sw" aria-hidden="true"></i>' + esc(full ? b.address : b.id) + "</span>";
  }

  /* ---------- derived lists ---------- */

  function matchesQuery(t, q) {
    var hay = t.subject + " " + t.messages.map(function (x) { return x.from.name + " " + x.from.email + " " + x.body.join(" "); }).join(" ");
    return hay.toLowerCase().indexOf(q) !== -1;
  }
  function visibleThreads() {
    var q = state.query.trim().toLowerCase();
    var out = D.threads.filter(function (t) {
      if (state.mailbox !== "all" && t.mailbox !== state.mailbox) { return false; }
      if (q) { return t.folder !== "spam" && t.folder !== "trash" && matchesQuery(t, q); }
      if (state.folder === "starred") { return t.starred && t.folder !== "trash" && t.folder !== "spam"; }
      return t.folder === state.folder;
    });
    out.sort(function (a, b) {
      if (state.layout === "lanes" && a.mailbox !== b.mailbox) { return boxIndex(a.mailbox) - boxIndex(b.mailbox); }
      return last(a).date < last(b).date ? 1 : -1;
    });
    return out;
  }
  function folderCount(id) {
    return D.threads.filter(function (t) {
      if (state.mailbox !== "all" && t.mailbox !== state.mailbox) { return false; }
      if (id === "snoozed" || id === "drafts") { return t.folder === id; }
      if (id === "inbox" || id === "spam") { return t.folder === id && unreadCount(t) > 0; }
      return false;
    }).length;
  }
  function mailboxCount(id) {
    return D.threads.filter(function (t) { return t.folder === "inbox" && unreadCount(t) > 0 && (id === "all" || t.mailbox === id); }).length;
  }

  /* ---------- rail ---------- */

  function renderRail() {
    els.folderNav.innerHTML = D.folders.map(function (f) {
      var n = folderCount(f.id);
      var on = !state.query && state.folder === f.id;
      return '<li><button type="button" class="nav-item" data-folder="' + f.id + '"' + (on ? ' aria-current="page"' : "") + ">" +
        icon(FOLDER_ICON[f.id]) + '<span class="nav-name">' + f.name + "</span>" +
        (n ? '<span class="nav-count">' + n + '<span class="vh"> ' + (f.id === "inbox" || f.id === "spam" ? "unread" : "messages") + "</span></span>" : "") +
        "</button></li>";
    }).join("");

    var boxes = [{ id: "all", address: "All mailboxes", tone: "all" }].concat(D.mailboxes);
    els.mailboxNav.innerHTML = boxes.map(function (b) {
      var n = mailboxCount(b.id);
      return '<li><button type="button" class="nav-item nav-box" data-mailbox="' + b.id + '" aria-pressed="' + (state.mailbox === b.id) + '" title="' + esc(b.address) + '">' +
        '<i class="box-sw box-' + b.tone + '" aria-hidden="true"></i><span class="nav-name">' + esc(b.address) + "</span>" +
        (n ? '<span class="nav-count">' + n + '<span class="vh"> unread</span></span>' : "") +
        "</button></li>";
    }).join("");
  }

  /* ---------- list ---------- */

  function rowHtml(t) {
    var total = t.messages.length, unread = unreadCount(t), l = last(t);
    var others = t.messages.filter(function (x) { return !x.mine; });
    var who = t.folder === "sent" || t.folder === "drafts" ? "To " + (l.to || "") : (others.length ? others[others.length - 1].from.name : l.from.name);
    var hasFile = t.messages.some(function (x) { return x.attachments && x.attachments.length; });
    var open = state.openId === t.id;
    var flags = "";
    if (t.warning) { flags += '<span class="flag flag-warn">' + icon("alert") + '<span class="vh">Possible phishing. </span></span>'; }
    if (hasFile) { flags += '<span class="flag">' + icon("clip") + '<span class="vh">Has an attachment. </span></span>'; }
    if (t.folder === "drafts") { flags += '<span class="flag-text">Draft</span>'; }
    return '<li class="row' + (unread ? " is-unread" : "") + (open ? " is-open" : "") + '" data-id="' + t.id + '">' +
      '<button type="button" class="row-main" data-open="' + t.id + '" tabindex="' + (state.cursor === t.id ? 0 : -1) + '"' + (open ? ' aria-current="true"' : "") + ">" +
        mark(unread, total) + '<span class="vh">' + markLabel(unread, total) + " </span>" +
        '<span class="row-from"><span class="row-name">' + esc(who) + "</span>" + (total > 1 ? '<span class="row-n">' + total + '<span class="vh"> messages</span></span>' : "") + "</span>" +
        '<span class="row-text"><span class="row-subject">' + esc(t.subject) + '</span><span class="row-snip">' + esc(l.body.join(" ")) + "</span></span>" +
        '<span class="row-flags">' + flags + "</span>" +
        boxTag(t.mailbox, false) +
        '<time class="row-when" datetime="' + l.date + '">' + shortDate(l.date) + "</time>" +
      "</button>" +
      '<button type="button" class="star" data-star="' + t.id + '" aria-pressed="' + !!t.starred + '" aria-label="' + (t.starred ? "Remove star: " : "Star: ") + esc(t.subject) + '" tabindex="' + (state.cursor === t.id ? 0 : -1) + '">' + icon("star") + "</button>" +
    "</li>";
  }

  function skeletonHtml(n) {
    var out = "";
    for (var i = 0; i < (n || 12); i++) {
      out += '<li class="row row-skel" aria-hidden="true"><span class="sk sk-dot"></span><span class="sk sk-a" style="--w:' + (50 + (i * 37) % 40) + '%"></span><span class="sk sk-b" style="--w:' + (45 + (i * 53) % 50) + '%"></span><span class="sk sk-c"></span></li>';
    }
    return out;
  }

  function renderList() {
    var q = state.query.trim();
    var threads = visibleThreads();
    var folderName = D.folders.filter(function (f) { return f.id === state.folder; })[0].name;
    els.title.textContent = q ? "Results for “" + q + "”" : folderName;
    document.title = (q ? "Search" : folderName) + " · " + D.brand;
    if (state.layout === "lanes") { renderLanes(threads, q); return; }
    els.lanes.hidden = true; els.lanes.innerHTML = "";

    if (state.loading) {
      els.list.setAttribute("aria-busy", "true");
      els.list.hidden = false; els.empty.hidden = true;
      els.list.innerHTML = skeletonHtml();
      els.meta.textContent = "Checking for mail…";
      return;
    }
    els.list.removeAttribute("aria-busy");

    if (!threads.some(function (t) { return t.id === state.cursor; })) { state.cursor = threads.length ? threads[0].id : null; }

    var unread = threads.filter(function (t) { return unreadCount(t) > 0; }).length;
    if (q) {
      els.meta.textContent = threads.length + (threads.length === 1 ? " conversation" : " conversations") + " in all folders except Spam and Trash";
    } else {
      els.meta.textContent = threads.length + (threads.length === 1 ? " conversation" : " conversations") + (unread ? ", " + unread + " unread" : "") + ". Checked " + state.lastChecked + ".";
    }

    if (!threads.length) {
      els.list.hidden = true; els.list.innerHTML = "";
      var copy = q
        ? ["No mail matches “" + esc(q) + "”", "Search looks at senders, subjects and message text in every folder except Spam and Trash." + (state.mailbox !== "all" ? " Only " + esc(mailbox(state.mailbox).address) + " is being searched." : "")]
        : EMPTY_COPY[state.folder];
      els.empty.innerHTML = "<h2>" + copy[0] + "</h2><p>" + copy[1] + "</p>" +
        (q ? '<button type="button" class="btn" data-action="clear-search">Clear search</button>' : "") +
        (!q && state.mailbox !== "all" ? '<button type="button" class="btn" data-mailbox="all">Show all mailboxes</button>' : "");
      els.empty.hidden = false;
      return;
    }
    els.empty.hidden = true; els.list.hidden = false;
    els.list.innerHTML = threads.map(rowHtml).join("");
  }

  /* Side by side: the same rows, one glass lane per mailbox. */
  function renderLanes(threads, q) {
    els.list.hidden = true; els.list.innerHTML = ""; els.empty.hidden = true; els.lanes.hidden = false;
    var folderName = D.folders.filter(function (f) { return f.id === state.folder; })[0].name;
    var head = function (b, count) {
      return '<header class="lane-head"><i class="box-sw box-' + b.tone + '" aria-hidden="true"></i><h2 id="lane-' + b.id + '" title="' + esc(b.address) + '">' + esc(b.address) + '</h2><span class="lane-count">' + count + "</span></header>";
    };
    if (state.loading) {
      els.lanes.setAttribute("aria-busy", "true");
      els.meta.textContent = "Checking for mail…";
      els.lanes.innerHTML = D.mailboxes.map(function (b) {
        return '<section class="lane pane" aria-labelledby="lane-' + b.id + '">' + head(b, "") + '<ul class="rows">' + skeletonHtml(4) + "</ul></section>";
      }).join("");
      return;
    }
    els.lanes.removeAttribute("aria-busy");
    if (!threads.some(function (t) { return t.id === state.cursor; })) { state.cursor = threads.length ? threads[0].id : null; }
    var unread = threads.filter(function (t) { return unreadCount(t) > 0; }).length;
    els.meta.textContent = threads.length + (threads.length === 1 ? " conversation" : " conversations") +
      (q ? " in all folders except Spam and Trash" : (unread ? ", " + unread + " unread" : "") + ". Checked " + state.lastChecked + ".");
    els.lanes.innerHTML = D.mailboxes.map(function (b) {
      var mine = threads.filter(function (t) { return t.mailbox === b.id; });
      var un = mine.filter(function (t) { return unreadCount(t) > 0; }).length;
      /* One unit per folder, so the lane heads read as a set: unread or "All read", drafts, sent. */
      var count = !mine.length ? "" :
        state.folder === "drafts" ? mine.length + (mine.length === 1 ? " draft" : " drafts") :
        state.folder === "sent" ? mine.length + " sent" :
        un ? un + " unread" : "All read";
      var body = mine.length
        ? '<ul class="rows" aria-labelledby="lane-' + b.id + '">' + mine.map(rowHtml).join("") + "</ul>"
        : '<p class="lane-empty">' + (q ? "No mail matches “" + esc(q) + "” in this mailbox." : "Nothing in " + folderName + " for this mailbox.") + "</p>";
      return '<section class="lane pane" data-lane="' + b.id + '" aria-labelledby="lane-' + b.id + '">' + head(b, count) + body + "</section>";
    }).join("");
  }

  function focusRow(id) {
    var btn = listRoot().querySelector('[data-open="' + id + '"]');
    if (btn) { btn.focus({ preventScroll: false }); }
  }
  function setCursor(id, focus) {
    state.cursor = id;
    Array.prototype.forEach.call(listRoot().querySelectorAll(".row:not(.row-skel)"), function (li) {
      var on = li.getAttribute("data-id") === id;
      li.querySelector(".row-main").tabIndex = on ? 0 : -1;
      li.querySelector(".star").tabIndex = on ? 0 : -1;
    });
    if (focus) { focusRow(id); }
  }
  function moveCursor(delta) {
    var threads = visibleThreads();
    if (!threads.length) { return; }
    var i = threads.map(function (t) { return t.id; }).indexOf(state.cursor);
    var next = threads[Math.max(0, Math.min(threads.length - 1, (i < 0 ? 0 : i + delta)))];
    setCursor(next.id, true);
  }
  /* Side by side: step to the neighbouring mailbox, keeping the place in the lane where possible. */
  function moveLane(delta) {
    var cur = byId(state.cursor);
    if (!cur) { return; }
    var threads = visibleThreads();
    var inLane = function (id) { return threads.filter(function (t) { return t.mailbox === id; }); };
    var at = inLane(cur.mailbox).indexOf(cur);
    for (var i = boxIndex(cur.mailbox) + delta; i >= 0 && i < D.mailboxes.length; i += delta) {
      var lane = inLane(D.mailboxes[i].id);
      if (lane.length) { setCursor(lane[Math.min(at, lane.length - 1)].id, true); return; }
    }
  }
  function setLayout(layout, focusSwitch) {
    state.layout = layout;
    if (layout === "lanes") { state.mailbox = "all"; }
    els.app.setAttribute("data-layout", layout); document.documentElement.setAttribute("data-layout", layout);
    Array.prototype.forEach.call(document.querySelectorAll(".vs"), function (b) { b.setAttribute("aria-pressed", String(b.getAttribute("data-layout") === layout)); });
    try { window.localStorage.setItem("inbox.layout", layout); } catch (err) { /* private mode or file access: the choice lasts for this visit */ }
    if (singlePane() && !isNarrow()) { els.app.setAttribute("data-view", state.openId ? "reader" : "list"); }
    render();
    if (focusSwitch) { document.querySelector('.vs[data-layout="' + layout + '"]').focus(); }
    else if (state.cursor) { focusRow(state.cursor); }
  }

  /* ---------- reader ---------- */

  function noticeHtml(t) {
    var out = "";
    if (t.warning) {
      out += '<div class="notice notice-warn" role="alert">' + icon("alert") + '<div><strong>Possible phishing.</strong> ' + esc(t.warning) + ' Links in this message are shown as plain text.</div><button type="button" class="btn" data-action="not-phishing">Not phishing</button></div>';
    }
    if (t.screener) {
      var s = last(t).from;
      out += '<div class="notice">' + icon("unread") + "<div><strong>First mail from this sender.</strong> " + esc(s.name) + " has not written to " + esc(mailbox(t.mailbox).address) + ' before.</div><span class="notice-actions"><button type="button" class="btn" data-action="approve">Approve</button><button type="button" class="btn" data-action="deny">Deny</button></span></div>';
    }
    if (t.list) {
      out += '<div class="notice">' + icon("unread") + "<div><strong>Mailing list.</strong> " + (t.unsubscribed ? "You asked to leave " + esc(t.list) + "." : "This is an issue of " + esc(t.list) + ".") + "</div>" + (t.unsubscribed ? "" : '<button type="button" class="btn" data-action="unsubscribe">Unsubscribe</button>') + "</div>";
    }
    if (t.folder === "snoozed") {
      out += '<div class="notice">' + icon("clock") + "<div><strong>Snoozed.</strong> Returns to the Inbox on " + esc(t.snoozedUntil) + '.</div><button type="button" class="btn" data-action="unsnooze">Move to Inbox now</button></div>';
    }
    if (t.folder === "drafts") {
      out += '<div class="notice">' + icon("draft") + '<div><strong>Draft.</strong> Not sent yet.</div><button type="button" class="btn" data-action="edit-draft">Continue writing</button></div>';
    }
    return out;
  }

  function messageHtml(t, x, i) {
    var key = t.id + ":" + i;
    var isLast = i === t.messages.length - 1;
    var openMsg = isLast || state.expanded[key];
    var to = x.to || (x.mine ? "" : mailbox(t.mailbox).address);
    if (!openMsg) {
      return '<li class="msg is-folded"><button type="button" class="msg-fold" data-expand="' + key + '" aria-expanded="false">' +
        '<span class="msg-fold-from">' + esc(x.from.name) + '</span><span class="msg-fold-snip">' + esc(x.body.join(" ")) + '</span><time datetime="' + x.date + '">' + shortDate(x.date) + "</time></button></li>";
    }
    var files = (x.attachments || []).map(function (f) {
      return '<li><button type="button" class="file" data-action="file" data-name="' + esc(f.name) + '">' + icon("clip") + '<span class="file-name">' + esc(f.name) + '</span><span class="file-size">' + esc(f.size) + "</span></button></li>";
    }).join("");
    return '<li class="msg">' +
      '<dl class="msg-head">' +
        "<div><dt>From</dt><dd><strong>" + esc(x.from.name) + '</strong> <span class="addr">' + esc(x.from.email) + "</span></dd></div>" +
        (to ? "<div><dt>To</dt><dd>" + esc(to) + "</dd></div>" : "") +
        '<div><dt>Date</dt><dd><time datetime="' + x.date + '">' + fullDate(x.date) + "</time></dd></div>" +
      "</dl>" +
      '<div class="msg-body">' + x.body.map(function (p) { return "<p>" + esc(p) + "</p>"; }).join("") + "</div>" +
      (files ? '<ul class="files" aria-label="Attachments">' + files + "</ul>" : "") +
    "</li>";
  }

  function renderReader() {
    var t = state.openId ? byId(state.openId) : null;
    els.reader.classList.toggle("is-empty", !t);
    if (!t) {
      els.reader.innerHTML = '<div class="reader-empty"><h2>No message open</h2><p>Choose a message from the list. With the keyboard, <kbd>J</kbd> and <kbd>K</kbd> move through the list and <kbd>Enter</kbd> opens a message.</p></div>';
      return;
    }
    var arriving = state.arriving === t.id; state.arriving = null;
    var threads = visibleThreads();
    var pos = threads.map(function (x) { return x.id; }).indexOf(t.id);
    var canFile = t.folder !== "trash";
    var replyTo = t.messages.filter(function (x) { return !x.mine; }).pop();
    var tool = function (action, ic, label, extra) {
      return '<button type="button" class="tool" data-action="' + action + '"' + (extra || "") + ">" + icon(ic) + '<span class="tool-label">' + label + "</span></button>";
    };
    els.reader.innerHTML =
      '<div class="reader-bar">' +
        '<button type="button" class="icon-btn only-phone bar-back" data-action="back" aria-label="Back to the list">' + icon("back") + "</button>" +
        '<div class="bar-actions" role="toolbar" aria-label="Message actions">' +
          (replyTo && t.folder !== "drafts" ? tool("reply", "reply", "Reply") : "") +
          (t.folder !== "archive" && canFile ? tool("archive", "archive", "Archive") : "") +
          (t.folder === "inbox" ? tool("snooze", "clock", "Snooze", ' title="Snooze until tomorrow, 09:00"') : "") +
          (canFile ? tool("trash", "trash", "Delete") : tool("restore", "inbox", "Move to Inbox")) +
          '<button type="button" class="icon-btn" data-action="toggle-read" aria-label="Mark as unread">' + icon("unread") + "</button>" +
          '<button type="button" class="icon-btn star" data-star="' + t.id + '" aria-pressed="' + !!t.starred + '" aria-label="' + (t.starred ? "Remove star" : "Star") + '">' + icon("star") + "</button>" +
        "</div>" +
        '<div class="bar-nav">' +
          '<span class="bar-pos">' + (pos + 1) + " of " + threads.length + "</span>" +
          '<button type="button" class="icon-btn" data-action="prev" aria-label="Previous conversation"' + (pos <= 0 ? " disabled" : "") + ">" + icon("up") + "</button>" +
          '<button type="button" class="icon-btn" data-action="next" aria-label="Next conversation"' + (pos < 0 || pos >= threads.length - 1 ? " disabled" : "") + ">" + icon("down") + "</button>" +
        "</div>" +
      "</div>" +
      '<article class="thread' + (arriving ? " is-arriving" : "") + '" id="thread"><div class="thread-inner">' +
        '<h2 class="thread-subject" id="threadSubject" tabindex="-1">' + esc(t.subject) + "</h2>" +
        '<p class="thread-meta">' + boxTag(t.mailbox, true) + "<span>" + t.messages.length + (t.messages.length === 1 ? " message" : " messages") + "</span></p>" +
        noticeHtml(t) +
        '<ol class="msgs">' + t.messages.map(function (x, i) { return messageHtml(t, x, i); }).join("") + "</ol>" +
        (replyTo && t.folder !== "drafts" ? '<div class="thread-reply"><button type="button" class="btn" data-action="reply">' + icon("reply") + "Reply to " + esc(replyTo.from.name) + '</button><button type="button" class="btn" data-action="forward">' + icon("forward") + "Forward</button></div>" : "") +
      "</div></article>";
    $("thread").scrollTop = 0;
  }

  function openThread(id, opts) {
    var t = byId(id);
    if (!t) { return; }
    if (state.openId !== id) { state.arriving = id; }
    state.openId = id; state.cursor = id; state.expanded = {};
    t.messages.forEach(function (x, i) { if (x.unread) { state.expanded[id + ":" + i] = true; } x.unread = false; });
    els.app.setAttribute("data-view", "reader");
    render();
    if (singlePane()) { var h = $("threadSubject"); if (h) { h.focus(); } }
    else if (!opts || opts.focusRow !== false) { focusRow(id); }
  }
  function closeReader() {
    els.app.setAttribute("data-view", "list");
    if (singlePane()) { state.openId = null; render(); }
    if (state.cursor) { focusRow(state.cursor); }
  }

  /* ---------- actions ---------- */

  var toastTimer = null, pendingUndo = null;
  function toast(text, undo, ms) {
    clearTimeout(toastTimer);
    pendingUndo = undo || null;
    els.toastText.textContent = text;
    els.toastUndo.hidden = !undo;
    els.toast.hidden = false;
    toastTimer = setTimeout(function () { els.toast.hidden = true; pendingUndo = null; }, ms || 6000);
  }
  function hideToast() { clearTimeout(toastTimer); els.toast.hidden = true; pendingUndo = null; }

  function target() { return byId(state.openId && !isListFocused() ? state.openId : (state.cursor || state.openId)); }
  function isListFocused() { return listRoot().contains(document.activeElement); }

  function moveThread(t, folder, label, extra) {
    var from = t.folder, wasOpen = state.openId === t.id, prevSnooze = t.snoozedUntil;
    var threads = visibleThreads(), i = threads.map(function (x) { return x.id; }).indexOf(t.id);
    var neighbour = threads[i + 1] || threads[i - 1] || null;
    t.folder = folder;
    if (extra) { for (var k in extra) { t[k] = extra[k]; } }
    if (wasOpen) { state.openId = !singlePane() && neighbour && unreadCount(neighbour) === 0 ? neighbour.id : null; if (singlePane()) { els.app.setAttribute("data-view", "list"); } }
    state.cursor = neighbour ? neighbour.id : null;
    render();
    if (state.cursor) { focusRow(state.cursor); } else { listRoot().focus(); }
    toast(label, function () {
      t.folder = from; t.snoozedUntil = prevSnooze;
      if (wasOpen) { state.openId = t.id; if (singlePane()) { els.app.setAttribute("data-view", "reader"); } }
      state.cursor = t.id; render(); focusRow(t.id);
    });
  }
  function toggleStar(t) { t.starred = !t.starred; render(); }
  function toggleRead(t) {
    if (unreadCount(t) > 0) { t.messages.forEach(function (x) { x.unread = false; }); }
    else {
      var others = t.messages.filter(function (x) { return !x.mine; });
      (others[others.length - 1] || last(t)).unread = true;
      if (state.openId === t.id) { state.openId = null; els.app.setAttribute("data-view", "list"); }
    }
    render();
    if (state.cursor) { focusRow(state.cursor); }
  }

  function act(action, el) {
    var t = action === "reply" || action === "forward" || el && els.reader.contains(el) ? byId(state.openId) : target();
    switch (action) {
      case "compose": openCompose(null); return;
      case "help": els.help.showModal(); return;
      case "clear-search": els.q.value = ""; state.query = ""; render(); els.q.focus(); return;
      case "back": closeReader(); return;
      case "prev": case "next":
        var threads = visibleThreads(), i = threads.map(function (x) { return x.id; }).indexOf(state.openId);
        var n = threads[i + (action === "next" ? 1 : -1)];
        if (n) { openThread(n.id, { focusRow: false }); var b = els.reader.querySelector('[data-action="' + action + '"]'); if (b && !b.disabled) { b.focus(); } else { $("threadSubject").focus(); } }
        return;
    }
    if (!t) { return; }
    switch (action) {
      case "reply": openCompose({ replyTo: t.id }); break;
      case "forward": openCompose({ forward: t.id }); break;
      case "archive": if (t.folder !== "archive" && t.folder !== "trash") { moveThread(t, "archive", "Archived. It stays in Archive and in search."); } break;
      case "trash": if (t.folder !== "trash") { moveThread(t, "trash", "Moved to Trash."); } break;
      case "restore": moveThread(t, "inbox", "Moved to Inbox."); break;
      case "snooze": moveThread(t, "snoozed", "Snoozed until Tue 8 Dec, 09:00.", { snoozedUntil: "Tue 8 Dec, 09:00" }); break;
      case "unsnooze": moveThread(t, "inbox", "Moved to Inbox."); break;
      case "toggle-read": toggleRead(t); break;
      case "star": toggleStar(t); break;
      case "not-phishing": t.warning = null; render(); toast("Marked as not phishing. " + last(t).from.name + " is trusted from now on."); break;
      case "approve": t.screener = false; render(); toast(last(t).from.name + " approved. Their mail goes to the Inbox."); break;
      case "deny": t.screener = false; moveThread(t, "trash", last(t).from.name + " denied. Message moved to Trash."); break;
      case "unsubscribe": t.unsubscribed = true; render(); toast("Asked " + t.list + " to stop sending to " + mailbox(t.mailbox).address + "."); break;
      case "edit-draft": openCompose({ draftId: t.id }); break;
      case "file": toast((el.getAttribute("data-name") || "The file") + " is sample data, so there is nothing to download."); break;
    }
  }

  /* ---------- compose ---------- */

  var composeReturn = null;
  function openCompose(ctx) {
    composeReturn = document.activeElement;
    state.compose = ctx || {};
    els.cFrom.innerHTML = D.mailboxes.map(function (b) { return '<option value="' + b.id + '">' + esc(b.address) + "</option>"; }).join("");
    els.cTo.value = ""; els.cSubject.value = ""; els.cBody.value = "";
    showToError("");
    var title = "New message";
    if (ctx && ctx.replyTo) {
      var t = byId(ctx.replyTo), r = t.messages.filter(function (x) { return !x.mine; }).pop();
      els.cFrom.value = t.mailbox; els.cTo.value = r.from.email;
      els.cSubject.value = /^re:/i.test(t.subject) ? t.subject : "Re: " + t.subject;
      title = "Reply";
    } else if (ctx && ctx.forward) {
      var f = byId(ctx.forward), lm = last(f);
      els.cFrom.value = f.mailbox; els.cSubject.value = "Fwd: " + f.subject;
      els.cBody.value = "\n\nForwarded message from " + lm.from.name + " <" + lm.from.email + ">, " + fullDate(lm.date) + ":\n\n" + lm.body.join("\n\n");
      title = "Forward";
    } else if (ctx && ctx.draftId) {
      var d = byId(ctx.draftId), dm = last(d);
      els.cFrom.value = d.mailbox; els.cTo.value = dm.to || ""; els.cSubject.value = d.subject; els.cBody.value = dm.body.join("\n\n");
      title = "Draft";
    } else if (state.mailbox !== "all") { els.cFrom.value = state.mailbox; }
    $("composeTitle").textContent = title;
    els.compose.hidden = false;
    els.app.inert = isNarrow();  // full-screen on a phone: keep focus inside the sheet
    (els.cTo.value ? els.cBody : els.cTo).focus();
    if (ctx && ctx.forward) { els.cBody.setSelectionRange(0, 0); }
  }
  function hasContent() { return !!(els.cTo.value.trim() || els.cBody.value.trim() || (els.cSubject.value.trim() && !(state.compose && state.compose.replyTo))); }
  function readForm() {
    return { from: els.cFrom.value, to: els.cTo.value.trim(), subject: els.cSubject.value.trim() || "(no subject)", body: els.cBody.value.trim().split(/\n{2,}/).filter(Boolean) };
  }
  function restoreFocus() {
    if (composeReturn && document.body.contains(composeReturn)) { composeReturn.focus(); } else if (state.cursor) { focusRow(state.cursor); }
  }
  function hideCompose() { els.compose.hidden = true; els.app.inert = false; state.compose = null; restoreFocus(); }
  function newId() { return "n" + Date.now().toString(36); }
  function mineMsg(f, date) {
    return { from: { name: D.me.name, email: mailbox(f.from).address }, to: f.to, date: date, unread: false, body: f.body.length ? f.body : [""], mine: true };
  }
  function closeCompose(discard) {
    if (!state.compose) { return; }
    var ctx = state.compose, f = readForm(), keep = !discard && hasContent();
    if (ctx.draftId) {
      var d = byId(ctx.draftId);
      if (discard) { D.threads.splice(D.threads.indexOf(d), 1); if (state.openId === d.id) { state.openId = null; } }
      else { d.mailbox = f.from; d.subject = f.subject; d.messages = [mineMsg(f, D.now)]; }
    } else if (keep) {
      D.threads.push({ id: newId(), folder: "drafts", mailbox: f.from, subject: f.subject, starred: false, messages: [mineMsg(f, D.now)] });
    }
    hideCompose(); render(); restoreFocus();
    toast(discard ? "Draft discarded." : (keep || ctx.draftId ? "Kept in Drafts." : "Closed. Nothing to keep."));
  }
  function showToError(msg) {
    els.cToErr.textContent = msg; els.cToErr.hidden = !msg;
    if (msg) { els.cTo.setAttribute("aria-invalid", "true"); } else { els.cTo.removeAttribute("aria-invalid"); }
  }
  function send() {
    var f = readForm(), ctx = state.compose;
    if (!f.to) { showToError("Add a recipient address, such as name@example.com."); els.cTo.focus(); return; }
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(f.to)) { showToError("“" + f.to + "” is not a complete address. It needs a name, an @ and a domain."); els.cTo.focus(); return; }
    hideCompose();
    var done = false;
    var timer = setTimeout(function () {
      done = true;
      if (ctx.replyTo) { byId(ctx.replyTo).messages.push(mineMsg(f, D.now)); }
      else {
        if (ctx.draftId) { var d = byId(ctx.draftId); if (d) { D.threads.splice(D.threads.indexOf(d), 1); if (state.openId === d.id) { state.openId = null; } } }
        D.threads.push({ id: newId(), folder: "sent", mailbox: f.from, subject: f.subject, starred: false, messages: [mineMsg(f, D.now)] });
      }
      var hadFocus = document.activeElement && document.activeElement.closest ? document.activeElement.closest(".row") : null;
      render();
      if (hadFocus && state.cursor) { focusRow(state.cursor); }
      toast("Sent from " + mailbox(f.from).address + ". Sample only: nothing left this page.");
    }, 5000);
    toast("Sending to " + f.to + " in 5 seconds.", function () {
      if (done) { return; }
      clearTimeout(timer);
      openCompose(ctx);
      els.cFrom.value = f.from; els.cTo.value = f.to; els.cSubject.value = f.subject === "(no subject)" ? "" : f.subject; els.cBody.value = f.body.join("\n\n");
    }, 5000);
  }

  /* ---------- drawer ---------- */

  function setDrawer(open) {
    els.rail.classList.toggle("is-open", open);
    els.scrim.hidden = !open;
    els.menuBtn.setAttribute("aria-expanded", String(open));
    document.querySelector(".work").inert = open;  // the drawer covers the work area: keep focus in the drawer
    if (open) { (els.rail.querySelector('[aria-current="page"]') || els.rail.querySelector("button")).focus(); }
    else if (document.activeElement && els.rail.contains(document.activeElement)) { els.menuBtn.focus(); }
  }

  /* ---------- render + events ---------- */

  function render() { renderRail(); renderList(); renderReader(); }

  function load(ms, after) {
    state.loading = true; renderList();
    setTimeout(function () { state.loading = false; if (after) { after(); } render(); }, ms);
  }

  document.addEventListener("click", function (e) {
    var el = e.target.closest("button, a");
    if (!el) { return; }
    if (el.hasAttribute("data-folder")) {
      state.folder = el.getAttribute("data-folder"); state.query = ""; els.q.value = "";
      if (singlePane()) { state.openId = null; els.app.setAttribute("data-view", "list"); }
      if (drawerMode()) { setDrawer(false); }
      render(); return;
    }
    if (el.hasAttribute("data-mailbox")) {
      var box = el.getAttribute("data-mailbox");
      if (drawerMode()) { setDrawer(false); }
      /* Side by side always shows every mailbox; picking one mailbox means one list. */
      if (state.layout === "lanes" && box !== "all") { state.mailbox = box; setLayout("list", false); return; }
      state.mailbox = box; render(); return;
    }
    if (el.hasAttribute("data-layout")) { setLayout(el.getAttribute("data-layout"), true); return; }
    if (el.hasAttribute("data-open")) { openThread(el.getAttribute("data-open")); return; }
    if (el.hasAttribute("data-star")) {
      var id = el.getAttribute("data-star"), inReader = els.reader.contains(el);
      toggleStar(byId(id));
      var again = (inReader ? els.reader : listRoot()).querySelector('[data-star="' + id + '"]');
      if (again) { again.focus(); }
      return;
    }
    if (el.hasAttribute("data-expand")) {
      state.expanded[el.getAttribute("data-expand")] = true; renderReader(); return;
    }
    if (el.hasAttribute("data-action")) { act(el.getAttribute("data-action"), el); }
  });

  window.addEventListener("resize", function () {
    if (state.compose) { els.app.inert = isNarrow(); }
    if (!drawerMode() && els.rail.classList.contains("is-open")) { setDrawer(false); }
  });
  els.menuBtn.addEventListener("click", function () { setDrawer(true); });
  $("railClose").addEventListener("click", function () { setDrawer(false); });
  els.scrim.addEventListener("click", function () { setDrawer(false); });
  $("refreshBtn").addEventListener("click", function () { load(700, function () { state.lastChecked = "10:06"; }); });
  $("helpClose").addEventListener("click", function () { els.help.close(); });
  els.help.addEventListener("click", function (e) { if (e.target === els.help) { els.help.close(); } });
  els.toastUndo.addEventListener("click", function () { var u = pendingUndo; hideToast(); if (u) { u(); } });

  $("searchForm").addEventListener("submit", function (e) { e.preventDefault(); if (state.cursor) { focusRow(state.cursor); } });
  els.q.addEventListener("input", function () {
    state.query = els.q.value;
    if (singlePane()) { state.openId = null; els.app.setAttribute("data-view", "list"); }
    render();
  });

  els.form.addEventListener("submit", function (e) { e.preventDefault(); send(); });
  $("composeClose").addEventListener("click", function () { closeCompose(false); });
  $("composeDiscard").addEventListener("click", function () { closeCompose(true); });
  els.cTo.addEventListener("input", function () { if (!els.cToErr.hidden) { showToError(""); } });

  [els.list, els.lanes].forEach(function (root) {
    root.addEventListener("focusin", function (e) {
      var li = e.target.closest(".row");
      if (li && li.getAttribute("data-id") !== state.cursor) { setCursor(li.getAttribute("data-id"), false); }
    });
  });

  document.addEventListener("keydown", function (e) {
    var tag = (e.target.tagName || "").toLowerCase();
    var typing = tag === "input" || tag === "textarea" || tag === "select";
    if (e.key === "Escape") {
      if (els.help.open) { return; }
      if (state.compose) { e.preventDefault(); closeCompose(false); return; }
      if (els.rail.classList.contains("is-open")) { setDrawer(false); return; }
      if (e.target === els.q && els.q.value) { e.preventDefault(); act("clear-search"); return; }
      if (singlePane() && els.app.getAttribute("data-view") === "reader") { closeReader(); return; }
      if (typing) { e.target.blur(); if (state.cursor) { focusRow(state.cursor); } }
      return;
    }
    if (typing || e.metaKey || e.ctrlKey || e.altKey || els.help.open) { return; }
    var inList = isListFocused();
    if (inList && (e.key === "ArrowDown" || e.key === "ArrowUp")) { e.preventDefault(); moveCursor(e.key === "ArrowDown" ? 1 : -1); return; }
    if (inList && state.layout === "lanes" && (e.key === "ArrowLeft" || e.key === "ArrowRight")) { e.preventDefault(); moveLane(e.key === "ArrowRight" ? 1 : -1); return; }
    if (inList && e.key === "Home") { e.preventDefault(); var a = visibleThreads()[0]; if (a) { setCursor(a.id, true); } return; }
    if (inList && e.key === "End") { e.preventDefault(); var z = visibleThreads().pop(); if (z) { setCursor(z.id, true); } return; }
    switch (e.key) {
      case "j": e.preventDefault(); moveCursor(inList ? 1 : 0); break;
      case "k": e.preventDefault(); moveCursor(inList ? -1 : 0); break;
      case "o": if (state.cursor) { openThread(state.cursor); } break;
      case "s": act("star"); if (state.cursor && inList) { focusRow(state.cursor); } break;
      case "u": act("toggle-read"); break;
      case "e": act("archive"); break;
      case "#": act("trash"); break;
      case "r": if (state.openId) { e.preventDefault(); act("reply"); } break;
      case "c": e.preventDefault(); openCompose(null); break;
      case "/": e.preventDefault(); els.q.focus(); els.q.select(); break;
      case "v": setLayout(state.layout === "lanes" ? "list" : "lanes", false); break;
      case "?": els.help.showModal(); break;
    }
  });

  $("marksLegend").innerHTML =
    "<li>" + mark(0, 1) + "<span>Read</span></li>" +
    "<li>" + mark(1, 4) + "<span>1 of 4 messages unread</span></li>" +
    "<li>" + mark(2, 4) + "<span>Half of the conversation unread</span></li>" +
    "<li>" + mark(1, 1) + "<span>Unread</span></li>";

  /* The product name lives in data.js (brand). */
  Array.prototype.forEach.call(document.querySelectorAll("[data-brand]"), function (n) { n.textContent = D.brand; });

  /* The view: ?view=lanes in the address wins, then the last choice, then one list. */
  (function () {
    var want = null;
    try { want = new URLSearchParams(window.location.search).get("view") || window.localStorage.getItem("inbox.layout"); } catch (err) { want = null; }
    if (want === "lanes") {
      state.layout = "lanes"; els.app.setAttribute("data-layout", "lanes"); document.documentElement.setAttribute("data-layout", "lanes");
      Array.prototype.forEach.call(document.querySelectorAll(".vs"), function (b) { b.setAttribute("aria-pressed", String(b.getAttribute("data-layout") === "lanes")); });
    }
  })();

  /* First paint: skeleton, then the Inbox. Nothing opens (or is marked read) until the reader asks. */
  renderRail(); renderList(); renderReader();
  setTimeout(function () {
    state.loading = false;
    var first = visibleThreads()[0];
    state.cursor = first ? first.id : null;
    render();
  }, 600);
})();
