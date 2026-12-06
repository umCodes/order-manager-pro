import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AlertCircle, ArrowLeft, Check, CheckCheck, LayoutTemplate, Phone, RotateCw, Search, Trash2, UserPen, UserPlus } from "lucide-react";
import {
  fetchWhatsAppChats,
  fetchFailedWhatsAppMessages,
  ignoreFailedWhatsAppMessages,
  resendFailedWhatsAppMessages,
  type FailedWhatsAppMessage,
  fetchWhatsAppConversation,
  retryWhatsAppMessage,
  type WhatsAppChat,
  type WhatsAppConversation,
  type WhatsAppMessage,
} from "../lib/api";
import {
  chatDisplayName,
  chatPreview,
  clearStoredConversation,
  deleteStoredMessage,
  loadStoredChats,
  loadStoredConversation,
  mergeServerConversation,
  saveStoredChats,
} from "../lib/whatsappStore";
import { markChatRead, refreshUnread, useUnread } from "../lib/unread";
import RefreshButton from "./RefreshButton";
import ConfirmModal from "./ConfirmModal";
import WhatsAppComposer from "./WhatsAppComposer";
import WhatsAppMedia from "./WhatsAppMedia";
import WhatsAppTemplates, { SendTemplateModal, SentTemplate } from "./WhatsAppTemplates";
import SaveWhatsAppContactModal from "./SaveWhatsAppContactModal";
import FilterChip from "./FilterChip";
import Skeleton from "./Skeleton";
import { useHistoryScreen, type HistoryScreenLevel } from "../lib/native/history";

/** Viewport shrinkage beyond this many px is taken to mean the on-screen keyboard is open. */
const KEYBOARD_THRESHOLD_PX = 120;

/** Holding a message this long opens its actions (copy / delete). */
const LONG_PRESS_MS = 500;

/**
 * An open conversation is loaded once when opened (and again on refresh or
 * when the app comes back to the foreground) — there's no open-ended
 * polling. The only repeated checking is right after sending: re-read this
 * often, for at most this long, so the new message's ticks (sent →
 * delivered → read, or failed) update promptly.
 */
const AFTER_SEND_POLL_MS = 3_000;
const AFTER_SEND_POLL_WINDOW_MS = 60_000;

/** Read and failed are final: a message's ticks won't change after either. */
function isSettled(message: WhatsAppMessage) {
  return message.status === "read" || message.status === "failed";
}

function initials(name: string) {
  const letters = name
    .replace(/\(.*\)/, "")
    .trim()
    .split(/\s+/)
    .slice(0, 2)
    .map((word) => word.charAt(0))
    .join("");
  return letters.toUpperCase() || "#";
}

function isSameDay(a: Date, b: Date) {
  return a.toDateString() === b.toDateString();
}

/** Messaging-app style timestamp: time today, "Yesterday", weekday this week, otherwise the date. */
function formatListTime(timestamp: number) {
  const date = new Date(timestamp);
  const now = new Date();
  if (isSameDay(date, now)) return date.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  const yesterday = new Date(now);
  yesterday.setDate(now.getDate() - 1);
  if (isSameDay(date, yesterday)) return "Yesterday";
  if (now.getTime() - date.getTime() < 6 * 24 * 60 * 60 * 1000) return date.toLocaleDateString([], { weekday: "short" });
  return date.toLocaleDateString();
}

function formatDayDivider(timestamp: number) {
  const date = new Date(timestamp);
  const now = new Date();
  if (isSameDay(date, now)) return "Today";
  const yesterday = new Date(now);
  yesterday.setDate(now.getDate() - 1);
  if (isSameDay(date, yesterday)) return "Yesterday";
  return date.toLocaleDateString([], { weekday: "long", month: "short", day: "numeric" });
}

/** The text "Copy" takes from a message: its own text, else a voice note's transcript. */
function copyableText(message: WhatsAppMessage) {
  if (message.text) return message.text;
  return message.transcript?.status === "ok" ? message.transcript.text : "";
}

/** One line describing a message, for a reply's quote: its text, or what kind of file it is. */
function quoteText(message: WhatsAppMessage) {
  if (message.media) {
    if (message.media.voice || message.type === "audio") return "🎤 Voice message";
    if (message.type === "image" || message.type === "sticker") return message.text ? `📷 ${message.text}` : "📷 Photo";
    if (message.type === "video") return message.text ? `🎥 ${message.text}` : "🎥 Video";
    return `📄 ${message.media.filename ?? "Document"}`;
  }
  return message.text || "Message";
}

function StatusTicks({ status }: { status?: string }) {
  if (status === "read") return <CheckCheck size={14} className="wa-bubble__ticks wa-bubble__ticks--read" />;
  if (status === "delivered") return <CheckCheck size={14} className="wa-bubble__ticks" />;
  if (status === "failed") return <AlertCircle size={14} className="wa-bubble__ticks wa-bubble__ticks--failed" aria-label="Not delivered" />;
  return <Check size={14} className="wa-bubble__ticks" />;
}

/**
 * Distinct values with how many contacts have each and their unread
 * messages. Places with unread messages come first (most unread first);
 * the rest keep the usual order, most contacts first (as on the Customers page).
 */
function rankedValues(
  chats: WhatsAppChat[],
  pick: (chat: WhatsAppChat) => string | undefined,
  unreadByPhone: Record<string, number>,
) {
  const groups = new Map<string, { count: number; unread: number }>();
  for (const chat of chats) {
    const value = pick(chat);
    if (!value) continue;
    const group = groups.get(value) ?? { count: 0, unread: 0 };
    group.count += 1;
    group.unread += unreadByPhone[chat.phone] ?? 0;
    groups.set(value, group);
  }
  return Array.from(groups.entries())
    .sort(([aValue, a], [bValue, b]) => b.unread - a.unread || b.count - a.count || aValue.localeCompare(bValue))
    .map(([value, group]) => ({ value, ...group }));
}

/** The read-state filter's steps, in the order a tap cycles through them (All is the default). */
const READ_FILTERS = ["all", "read", "unread"] as const;
type ReadFilter = (typeof READ_FILTERS)[number];
const READ_FILTER_LABELS: Record<ReadFilter, string> = { all: "All", read: "Read", unread: "Unread" };

/** Unread messages across these chats. */
function unreadIn(chats: WhatsAppChat[], unreadByPhone: Record<string, number>) {
  return chats.reduce((sum, chat) => sum + (unreadByPhone[chat.phone] ?? 0), 0);
}

/**
 * The WhatsApp tab of the Messages page: every customer with a phone on file
 * (plus any other number that has written in), listed like a messaging app's
 * chats, and a chat view for the selected one. History is whatever the
 * webhook and this app have stored (kept for 7 days); replying is only
 * possible within 24 hours of the contact's last message.
 */
/**
 * Whether this page load has already asked about failed messages — so the
 * prompt opens by itself once on opening the WhatsApp tab, again only after
 * a reload (the toolbar's failed-messages button opens it any time).
 */
let failedPromptAsked = false;

export default function WhatsAppInbox() {
  // Shown straight from this device's copy, then refreshed from the server.
  const [chats, setChats] = useState<WhatsAppChat[] | null>(() => loadStoredChats());
  const [chatsError, setChatsError] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [cityFilter, setCityFilter] = useState<string | null>(null);
  const [districtFilter, setDistrictFilter] = useState<string | null>(null);
  const [readFilter, setReadFilter] = useState<ReadFilter>("all");
  const [openChat, setOpenChat] = useState<WhatsAppChat | null>(null);
  const [isTemplatesOpen, setIsTemplatesOpen] = useState(false);

  const unread = useUnread();

  const loadChats = useCallback(
    () =>
      // The unread badges refresh along with the list (and its refresh button).
      Promise.all([
        refreshUnread(),
        fetchWhatsAppChats()
          .then((list) => {
            setChats(list);
            saveStoredChats(list);
            setChatsError(null);
          })
          .catch((e) => setChatsError(e instanceof Error ? e.message : "Failed to load chats")),
      ]),
    [],
  );

  useEffect(() => {
    loadChats();
  }, [loadChats]);

  // Failed messages: counted on the toolbar's button whenever the tab opens
  // (and on refresh); the resend prompt opens by itself once per page load
  // (see failedPromptAsked), and from the button any time.
  const [failed, setFailed] = useState<FailedWhatsAppMessage[]>([]);
  const [isFailedPromptOpen, setIsFailedPromptOpen] = useState(false);
  const [isResending, setIsResending] = useState(false);
  const [resendError, setResendError] = useState<string | null>(null);
  const [resendNotice, setResendNotice] = useState<string | null>(null);
  // Ignoring failed messages: a separate confirm (two taps) after choosing it in the prompt,
  // for exactly the messages the prompt showed.
  const [ignoring, setIgnoring] = useState<FailedWhatsAppMessage[] | null>(null);
  const [isIgnoring, setIsIgnoring] = useState(false);
  const [ignoreError, setIgnoreError] = useState<string | null>(null);
  const loadFailed = useCallback(
    () =>
      fetchFailedWhatsAppMessages()
        .then((list) => {
          setFailed(list);
          return list;
        })
        .catch(() => [] as FailedWhatsAppMessage[]),
    [],
  );
  useEffect(() => {
    loadFailed().then((list) => {
      if (failedPromptAsked || list.length === 0) return;
      failedPromptAsked = true;
      setIsFailedPromptOpen(true);
    });
  }, [loadFailed]);

  function handleResendFailed() {
    setIsResending(true);
    setResendError(null);
    resendFailedWhatsAppMessages(failed)
      .then(({ sent, failed: failedAgain }) => {
        setIsFailedPromptOpen(false);
        setResendNotice(
          failedAgain.length === 0
            ? `Sent ${sent} message${sent === 1 ? "" : "s"} again.`
            : `Sent ${sent} again; ${failedAgain.length} failed again (${failedAgain[0].error}).`,
        );
        loadChats();
        loadFailed();
      })
      .catch((e) => setResendError(e instanceof Error ? e.message : "Failed to resend messages"))
      .finally(() => setIsResending(false));
  }

  function handleIgnoreFailed() {
    if (!ignoring) return;
    setIsIgnoring(true);
    setIgnoreError(null);
    ignoreFailedWhatsAppMessages(ignoring)
      .then(({ ignored }) => {
        setIgnoring(null);
        setResendNotice(`Ignored ${ignored} failed message${ignored === 1 ? "" : "s"}. ${ignored === 1 ? "It" : "They"} won't be offered again.`);
        loadChats();
        loadFailed();
      })
      .catch((e) => setIgnoreError(e instanceof Error ? e.message : "Failed to ignore the messages"))
      .finally(() => setIsIgnoring(false));
  }

  // Last-message previews, with local deletes applied. Re-read whenever the
  // list changes identity — including on returning from a chat, below.
  const previews = useMemo(
    () => new Map((chats ?? []).map((chat) => [chat.phone, chatPreview(chat)] as const)),
    [chats],
  );

  if (openChat) {
    return (
      <ChatView
        chat={openChat}
        onContactChange={(updated) => {
          if (updated) {
            setOpenChat(updated);
            return;
          }
          // Removed: back to whatever the server names the number now (its WhatsApp profile name, or the number).
          setOpenChat({ phone: openChat.phone, name: `+${openChat.phone}`, last_message: openChat.last_message });
          fetchWhatsAppChats()
            .then((list) => {
              setChats(list);
              saveStoredChats(list);
              const current = list.find((c) => c.phone === openChat.phone);
              if (current) setOpenChat(current);
            })
            .catch(() => {});
        }}
        onBack={() => {
          setOpenChat(null);
          // A new array so the previews pick up anything deleted in the chat
          // right away, even before (or without) the server reload.
          setChats((current) => (current ? [...current] : current));
          loadChats();
        }}
      />
    );
  }

  if (isTemplatesOpen) {
    return (
      <WhatsAppTemplates
        chats={chats ?? []}
        onBack={() => setIsTemplatesOpen(false)}
        onSent={(chat) => {
          // Straight to the chat, to watch the template's delivery ticks.
          setIsTemplatesOpen(false);
          setOpenChat(chat);
        }}
      />
    );
  }

  const allChats = chats ?? [];
  const cityOptions = rankedValues(allChats, (chat) => chat.city, unread.chats);
  const chatsInCity = cityFilter ? allChats.filter((chat) => chat.city === cityFilter) : allChats;
  const districtOptions = rankedValues(chatsInCity, (chat) => chat.district, unread.chats);

  const normalizedQuery = query.trim().toLowerCase();
  const hasUnread = (chat: WhatsAppChat) => (unread.chats[chat.phone] ?? 0) > 0;
  const visibleChats = chatsInCity
    .filter(
      (chat) =>
        (!districtFilter || chat.district === districtFilter) &&
        (readFilter === "all" || (readFilter === "unread") === hasUnread(chat)) &&
        (!normalizedQuery ||
          chat.name.toLowerCase().includes(normalizedQuery) ||
          chat.customer_name?.toLowerCase().includes(normalizedQuery) ||
          chat.phone.includes(normalizedQuery.replace(/\D/g, "") || normalizedQuery)),
    )
    // Chats with unread messages always come first; otherwise the server's order (most recent first).
    .toSorted((a, b) => Number(hasUnread(b)) - Number(hasUnread(a)));

  return (
    <div>
      <div className="wa-list__toolbar">
        <div className="search-field wa-list__search">
          <Search size={16} className="search-field__icon" />
          <input
            type="text"
            className="input search-field__input"
            placeholder="Search contacts"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
        </div>
        {/* Each tap moves on: All → Read → Unread → All. */}
        <button
          type="button"
          className={`wa-chip wa-chip--toggle wa-read-filter${readFilter !== "all" ? " wa-chip--active" : ""}`}
          onClick={() => setReadFilter((current) => READ_FILTERS[(READ_FILTERS.indexOf(current) + 1) % READ_FILTERS.length])}
          aria-label={`Showing ${READ_FILTER_LABELS[readFilter].toLowerCase()} chats — tap to change`}
          title="Filter by read / unread"
        >
          {READ_FILTER_LABELS[readFilter]}
        </button>
        <RefreshButton onRefresh={() => Promise.all([loadChats(), loadFailed()])} />
        <button
          type="button"
          className={`icon-btn wa-failed-btn${failed.length > 0 ? " wa-failed-btn--some" : ""}`}
          onClick={() => {
            setResendError(null);
            setIsFailedPromptOpen(true);
          }}
          disabled={failed.length === 0}
          aria-label={`${failed.length} failed message${failed.length === 1 ? "" : "s"} — resend`}
          title={failed.length > 0 ? "Resend failed messages" : "No failed messages"}
        >
          <AlertCircle size={14} />
          <span className="wa-failed-btn__count">{failed.length}</span>
        </button>
        <button
          type="button"
          className="icon-btn"
          onClick={() => setIsTemplatesOpen(true)}
          aria-label="Templates"
          title="Templates"
        >
          <LayoutTemplate size={14} />
        </button>
      </div>

      {/* Only worth a row when customers are spread over more than one city. */}
      {cityOptions.length > 1 && (
        <div className="wa-chips" role="group" aria-label="Filter by city">
          <FilterChip
            label="All cities"
            unread={unreadIn(allChats, unread.chats)}
            active={cityFilter === null}
            onClick={() => {
              setCityFilter(null);
              setDistrictFilter(null);
            }}
          />
          {cityOptions.map(({ value, count, unread: placeUnread }) => (
            <FilterChip
              key={value}
              label={value}
              count={count}
              unread={placeUnread}
              active={cityFilter === value}
              onClick={() => {
                setCityFilter(value);
                setDistrictFilter(null);
              }}
            />
          ))}
        </div>
      )}

      {districtOptions.length > 0 && (
        <div className="wa-chips" role="group" aria-label="Filter by district">
          <FilterChip
            label="All"
            count={chatsInCity.length}
            unread={unreadIn(chatsInCity, unread.chats)}
            active={districtFilter === null}
            onClick={() => setDistrictFilter(null)}
          />
          {districtOptions.map(({ value, count, unread: placeUnread }) => (
            <FilterChip
              key={value}
              label={value}
              count={count}
              unread={placeUnread}
              active={districtFilter === value}
              onClick={() => setDistrictFilter(value)}
            />
          ))}
        </div>
      )}

      {chatsError && <div className="form-error">{chatsError}</div>}
      {resendNotice && <div className="day-warning">{resendNotice}</div>}

      {isFailedPromptOpen && failed.length > 0 && (
        <ConfirmModal
          title="Resend failed messages?"
          message={`${failed.length} WhatsApp message${failed.length === 1 ? "" : "s"} failed to send in the last 7 days${
            failed.length <= 3
              ? `: ${failed.map((m) => `${allChats.find((c) => c.phone === m.phone)?.name ?? `+${m.phone}`}`).join(", ")}`
              : ""
          }. Send ${failed.length === 1 ? "it" : "them"} again now, exactly as before? Each is only ever resent once.`}
          confirmLabel={isResending ? "Sending..." : `Resend ${failed.length}`}
          cancelLabel="Not now"
          error={resendError}
          isConfirming={isResending}
          onConfirm={handleResendFailed}
          onCancel={() => setIsFailedPromptOpen(false)}
          secondaryAction={{
            label: `Ignore ${failed.length === 1 ? "it" : "these"}…`,
            onClick: () => {
              setIsFailedPromptOpen(false);
              setIgnoreError(null);
              setIgnoring(failed);
            },
          }}
        />
      )}

      {ignoring && ignoring.length > 0 && (
        <ConfirmModal
          title={`Ignore ${ignoring.length} failed message${ignoring.length === 1 ? "" : "s"}?`}
          message={`${ignoring.length === 1 ? "It" : "They"} will be removed from this list for good and can't be resent, from here or from the chat. The customer${
            ignoring.length === 1 ? " won't get it" : "s won't get them"
          }. This can't be undone.`}
          confirmLabel={isIgnoring ? "Ignoring..." : `Ignore ${ignoring.length}`}
          cancelLabel="Keep"
          requireDoubleTap
          armedLabel="Tap again to ignore"
          error={ignoreError}
          isConfirming={isIgnoring}
          onConfirm={handleIgnoreFailed}
          onCancel={() => setIgnoring(null)}
        />
      )}

      {chats === null && !chatsError ? (
        <Skeleton />
      ) : visibleChats.length === 0 ? (
        <div className="items-area__empty">
          {normalizedQuery
            ? "No matching contacts"
            : readFilter === "unread"
              ? "No unread messages"
              : readFilter === "read"
                ? "No read chats"
                : "No contacts with a phone number"}
        </div>
      ) : (
        <div className="wa-list">
          {visibleChats.map((chat) => {
            const preview = previews.get(chat.phone);
            const unreadCount = unread.chats[chat.phone] ?? 0;
            return (
              <button
                key={`${chat.phone}-${chat.customer_id ?? ""}`}
                type="button"
                className={`wa-list__row${unreadCount > 0 ? " wa-list__row--unread" : ""}`}
                onClick={() => setOpenChat(chat)}
              >
                <span className="wa-avatar">{initials(chat.name)}</span>
                <span className="wa-list__main">
                  <span className="wa-list__top">
                    <span className={`wa-list__name${chat.name_source === "whatsapp" ? " wa-list__name--profile" : ""}`}>
                      {chatDisplayName(chat)}
                    </span>
                    {chat.name_source === "whatsapp" && <span className="badge wa-profile-badge">WhatsApp name</span>}
                    {chat.customer_name && <span className="wa-list__customer">{chat.customer_name}</span>}
                    {preview && <span className="wa-list__time">{formatListTime(preview.timestamp)}</span>}
                  </span>
                  <span className="wa-list__bottom">
                    <span className="wa-list__preview">
                      {preview ? `${preview.direction === "out" ? "You: " : ""}${preview.text}` : `+${chat.phone}`}
                    </span>
                    {unreadCount > 0 && (
                      <span className="unread-badge" aria-label={`${unreadCount} unread`}>
                        {unreadCount > 99 ? "99+" : unreadCount}
                      </span>
                    )}
                  </span>
                </span>
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}

/**
 * Full-screen conversation (covers the tab bar): header with the back button
 * and contact name, the message history scrolling in between, and the reply
 * box fixed at the bottom.
 */
export function ChatView({
  chat,
  onBack,
  onContactChange,
  historyLevel = "tab",
}: {
  chat: WhatsAppChat;
  onBack: () => void;
  /** After saving the number to the contact list (with its new entry), or removing it (undefined). */
  onContactChange: (chat: WhatsAppChat | undefined) => void;
  /** "top" when opened over a customer's page rather than from the Messages tab (see useHistoryScreen). */
  historyLevel?: HistoryScreenLevel;
}) {
  // A screen of its own, so the phone's back button closes the chat (and not the app or the page under it).
  useHistoryScreen("wa-chat", historyLevel, onBack);
  // This device's copy shows instantly; opening the chat then refreshes it.
  const [conversation, setConversation] = useState<WhatsAppConversation | null>(() => loadStoredConversation(chat.phone));
  const [loadError, setLoadError] = useState<string | null>(null);
  const [sendError, setSendError] = useState<string | null>(null);
  const [retryingMessage, setRetryingMessage] = useState<WhatsAppMessage | null>(null);
  const [isRetrying, setIsRetrying] = useState(false);
  const [retryError, setRetryError] = useState<string | null>(null);
  const [actionMessage, setActionMessage] = useState<WhatsAppMessage | null>(null);
  const [isClearConfirmOpen, setIsClearConfirmOpen] = useState(false);
  const [isCallOpen, setIsCallOpen] = useState(false);
  const [isTemplateOpen, setIsTemplateOpen] = useState(false);
  const [isContactOpen, setIsContactOpen] = useState(false);
  const [replyingTo, setReplyingTo] = useState<WhatsAppMessage | null>(null);
  const chatRef = useRef<HTMLDivElement>(null);
  const messagesRef = useRef<HTMLDivElement>(null);
  const lastMessageId = conversation?.messages.at(-1)?.id;
  // Until when to keep checking a just-sent message (0 = not checking), and
  // which message that is.
  const fastPollUntilRef = useRef(0);
  const watchedMessageIdRef = useRef<string | null>(null);
  // Starts the after-send checks; loads the conversation now (refresh button).
  const startAfterSendPollRef = useRef<() => void>(() => {});
  const loadRef = useRef<() => Promise<void>>(() => Promise.resolve());

  // Loads once on open, again when the app returns to the foreground, and
  // repeatedly only during the after-send window. Leaving the chat stops
  // everything; reopening it loads the latest state anyway.
  useEffect(() => {
    let cancelled = false;
    let timer: number | undefined;

    function scheduleAfterSendCheck() {
      window.clearTimeout(timer);
      timer = undefined;
      if (Date.now() < fastPollUntilRef.current) timer = window.setTimeout(load, AFTER_SEND_POLL_MS);
    }

    function load() {
      return fetchWhatsAppConversation(chat.phone)
        .then((result) => {
          if (cancelled) return;
          setConversation(mergeServerConversation(chat.phone, result));
          setLoadError(null);
          // Everything up to now has been shown: clear this chat's unread badge.
          markChatRead(chat.phone);
          // A poll that started before the send won't have the message yet:
          // keep watching until a response actually shows it settled.
          const watched = result.messages.find((m) => m.id === watchedMessageIdRef.current);
          if (watched && isSettled(watched)) fastPollUntilRef.current = 0;
        })
        .catch((e) => {
          if (!cancelled) setLoadError(e instanceof Error ? e.message : "Failed to load conversation");
        })
        .finally(() => {
          if (!cancelled) scheduleAfterSendCheck();
        });
    }

    function handleVisibilityChange() {
      if (document.visibilityState === "visible") load();
    }

    loadRef.current = load;
    startAfterSendPollRef.current = scheduleAfterSendCheck;
    load();
    document.addEventListener("visibilitychange", handleVisibilityChange);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", handleVisibilityChange);
      loadRef.current = () => Promise.resolve();
      startAfterSendPollRef.current = () => {};
    };
  }, [chat.phone]);

  /** Shows a conversation returned by a send, then watches the new message's status for a while. */
  function showSentConversation(result: WhatsAppConversation) {
    const merged = mergeServerConversation(chat.phone, result);
    setConversation(merged);
    const sent = merged.messages.findLast((m) => m.direction === "out");
    if (!sent || isSettled(sent)) return;
    watchedMessageIdRef.current = sent.id;
    fastPollUntilRef.current = Date.now() + AFTER_SEND_POLL_WINDOW_MS;
    startAfterSendPollRef.current();
  }

  function handleDeleteMessage(message: WhatsAppMessage) {
    if (conversation) setConversation(deleteStoredMessage(chat.phone, message, conversation));
    setActionMessage(null);
  }

  function handleClearChat() {
    if (conversation) setConversation(clearStoredConversation(chat.phone, conversation));
    setIsClearConfirmOpen(false);
  }

  function handleReplyTo(message: WhatsAppMessage) {
    setReplyingTo(message);
    setActionMessage(null);
  }

  /** Scrolls to a quoted message and flashes it, if it's still in the history. */
  function jumpToMessage(id: string) {
    const element = document.getElementById(`wa-msg-${id}`);
    if (!element) return;
    element.scrollIntoView({ behavior: "smooth", block: "center" });
    element.classList.remove("wa-bubble-row--flash");
    void element.offsetWidth; // restart the animation
    element.classList.add("wa-bubble-row--flash");
  }

  function handleCopyMessage(message: WhatsAppMessage) {
    navigator.clipboard?.writeText(copyableText(message)).catch(() => {});
    setActionMessage(null);
  }

  // Keep the chat exactly the size of the visible area. A fixed full-height
  // panel doesn't shrink when the on-screen keyboard opens, so mobile browsers
  // scroll the page to reveal the reply box and the header slides out of view.
  // Tracking the visual viewport keeps the header pinned at the top and the
  // reply box just above the keyboard, with the messages scrolling in between.
  useEffect(() => {
    const viewport = window.visualViewport;
    const panel = chatRef.current;
    if (!viewport || !panel) return;
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";

    function fit() {
      if (!viewport || !panel) return;
      const list = messagesRef.current;
      const wasAtBottom = list ? list.scrollHeight - list.scrollTop - list.clientHeight < 24 : false;
      panel.style.top = `${viewport.offsetTop}px`;
      panel.style.height = `${viewport.height}px`;
      panel.classList.toggle("wa-chat--keyboard", window.innerHeight - viewport.height > KEYBOARD_THRESHOLD_PX);
      if (list && wasAtBottom) list.scrollTop = list.scrollHeight;
    }

    fit();
    viewport.addEventListener("resize", fit);
    viewport.addEventListener("scroll", fit);
    return () => {
      viewport.removeEventListener("resize", fit);
      viewport.removeEventListener("scroll", fit);
      document.body.style.overflow = previousOverflow;
    };
  }, []);

  // Jump to the newest message whenever one arrives (not when an older one is deleted).
  useEffect(() => {
    const list = messagesRef.current;
    if (list) list.scrollTop = list.scrollHeight;
  }, [lastMessageId]);

  function handleRetry() {
    if (!retryingMessage) return;
    setIsRetrying(true);
    setRetryError(null);
    retryWhatsAppMessage(chat.phone, retryingMessage.id)
      .then((result) => {
        showSentConversation(result);
        setRetryingMessage(null);
      })
      .catch((e: Error & { conversation?: WhatsAppConversation }) => {
        // The new attempt is in the conversation as its own failed message.
        if (e.conversation) {
          setConversation(mergeServerConversation(chat.phone, e.conversation));
          setRetryingMessage(null);
          setSendError(`Sent again, but it failed: ${e.message}`);
        } else {
          setRetryError(e.message);
        }
      })
      .finally(() => setIsRetrying(false));
  }

  const messages = conversation?.messages ?? [];
  const canReply = conversation?.can_reply ?? false;
  const messagesById = new Map(messages.map((m) => [m.id, m]));
  // Only messages WhatsApp gave an id can be quoted (not ones that failed before sending).
  const canQuote = (message: WhatsAppMessage) => canReply && !message.id.startsWith("failed-");

  return (
    <div className="wa-chat" ref={chatRef}>
      <div className="wa-chat__header">
        <button type="button" className="icon-btn" onClick={onBack} aria-label="Back to contacts">
          <ArrowLeft size={18} />
        </button>
        <span className="wa-avatar wa-avatar--small">{initials(chat.name)}</span>
        <div className="wa-chat__title">
          <div className="wa-chat__name">{chatDisplayName(chat)}</div>
          {chat.name_source === "whatsapp" && <div className="wa-chat__subtitle">+{chat.phone} · WhatsApp name</div>}
          {chat.name_source !== "whatsapp" && (chat.saved || chat.customer_name) && (
            <div className="wa-chat__subtitle">{chat.customer_name ? `${chat.customer_name} · +${chat.phone}` : `+${chat.phone}`}</div>
          )}
        </div>
        <div className="wa-chat__header-actions">
          {/* Numbers that aren't a customer's: name them or link them to a customer. */}
          {(!chat.customer_id || chat.saved) && (
            <button
              type="button"
              className="icon-btn"
              onClick={() => setIsContactOpen(true)}
              aria-label={chat.saved ? "Edit contact" : "Save contact"}
              title={chat.saved ? "Edit contact" : "Save contact"}
            >
              {chat.saved ? <UserPen size={14} /> : <UserPlus size={14} />}
            </button>
          )}
          <RefreshButton onRefresh={() => loadRef.current()} />
          <button
            type="button"
            className="icon-btn"
            onClick={() => setIsClearConfirmOpen(true)}
            disabled={messages.length === 0}
            aria-label="Clear chat"
            title="Clear chat"
          >
            <Trash2 size={14} />
          </button>
          <button
            type="button"
            className="icon-btn"
            onClick={() => setIsTemplateOpen(true)}
            aria-label="Send a template"
            title="Send a template"
          >
            <LayoutTemplate size={14} />
          </button>
          <button
            type="button"
            className="icon-btn"
            onClick={() => setIsCallOpen(true)}
            aria-label={`Call +${chat.phone}`}
            title="Call"
          >
            <Phone size={14} />
          </button>
        </div>
      </div>

      <div className="wa-chat__messages" ref={messagesRef}>
        {loadError && <div className="form-error">{loadError}</div>}
        {conversation === null && !loadError ? (
          <Skeleton />
        ) : messages.length === 0 ? (
          <div className="items-area__empty">No messages</div>
        ) : (
          messages.map((message, index) => {
            const previous = messages[index - 1];
            const showDivider = !previous || !isSameDay(new Date(previous.timestamp), new Date(message.timestamp));
            return (
              <div key={message.id}>
                {showDivider && <div className="wa-chat__day">{formatDayDivider(message.timestamp)}</div>}
                <MessageBubble
                  phone={chat.phone}
                  message={message}
                  quoted={message.reply_to ? { message: messagesById.get(message.reply_to), contactName: chat.name } : undefined}
                  onQuoteClick={() => message.reply_to && jumpToMessage(message.reply_to)}
                  onRetry={() => {
                    setRetryError(null);
                    setRetryingMessage(message);
                  }}
                  onLongPress={() => setActionMessage(message)}
                />
              </div>
            );
          })
        )}
      </div>

      {sendError && <div className="form-error wa-chat__error">{sendError}</div>}
      <WhatsAppComposer
        phone={chat.phone}
        canReply={canReply || conversation === null}
        closedNotice="WhatsApp only allows replies within 24 hours of the contact's last message. A template can be sent any time."
        closedAction={
          <button type="button" className="btn btn--secondary wa-composer__template-btn" onClick={() => setIsTemplateOpen(true)}>
            <LayoutTemplate size={15} />
            Send a template
          </button>
        }
        replyTo={replyingTo ? { id: replyingTo.id, author: replyingTo.direction === "out" ? "You" : chat.name, text: quoteText(replyingTo) } : null}
        onCancelReply={() => setReplyingTo(null)}
        onSent={(result) => {
          setSendError(null);
          setReplyingTo(null);
          showSentConversation(result);
        }}
      />

      {actionMessage && (
        <div className="modal-overlay">
          <div className="modal-overlay__backdrop" onClick={() => setActionMessage(null)} />
          <div className="modal">
            <div className="modal__title">Message</div>
            <div className="invoice-details__summary-row" style={{ marginBottom: 14 }}>
              Deleting removes it from this device only — {chat.name} still has it.
            </div>
            <div className="wa-message-actions">
              {canQuote(actionMessage) && (
                <button type="button" className="btn btn--primary" onClick={() => handleReplyTo(actionMessage)}>
                  Reply
                </button>
              )}
              {copyableText(actionMessage) && (
                <button type="button" className="btn btn--secondary" onClick={() => handleCopyMessage(actionMessage)}>
                  {actionMessage.text ? "Copy text" : "Copy transcript"}
                </button>
              )}
              <button type="button" className="btn btn--secondary" onClick={() => handleDeleteMessage(actionMessage)}>
                Delete for me
              </button>
              <button type="button" className="btn btn--secondary" onClick={() => setActionMessage(null)}>
                Cancel
              </button>
            </div>
          </div>
        </div>
      )}

      {isCallOpen && (
        <div className="modal-overlay">
          <div className="modal-overlay__backdrop" onClick={() => setIsCallOpen(false)} />
          <div className="modal">
            <div className="modal__title">Call {chat.name}</div>
            <div className="wa-call__number">+{chat.phone}</div>
            <div className="invoice-details__actions" style={{ marginTop: 14 }}>
              <button type="button" className="btn btn--secondary" onClick={() => setIsCallOpen(false)}>
                Cancel
              </button>
              {/* Opens the phone's dialer with the number filled in. */}
              <a className="btn btn--primary wa-call__dial" href={`tel:+${chat.phone}`} onClick={() => setIsCallOpen(false)}>
                <Phone size={16} />
                Call
              </a>
            </div>
          </div>
        </div>
      )}

      {isTemplateOpen && (
        <SendTemplateModal
          chat={chat}
          onClose={() => setIsTemplateOpen(false)}
          onSent={({ conversation, error }) => {
            setIsTemplateOpen(false);
            setSendError(error ? `Template not sent: ${error}` : null);
            showSentConversation(conversation);
          }}
        />
      )}

      {isContactOpen && (
        <SaveWhatsAppContactModal
          chat={chat}
          onClose={() => setIsContactOpen(false)}
          onSaved={(updated) => {
            setIsContactOpen(false);
            onContactChange({ ...updated, last_message: chat.last_message });
          }}
          onRemoved={() => {
            setIsContactOpen(false);
            onContactChange(undefined);
          }}
        />
      )}

      {isClearConfirmOpen && (
        <ConfirmModal
          title="Clear chat?"
          message={`Remove all messages with ${chat.name} from this device? They still have them, and new messages will still show up here.`}
          confirmLabel="Clear chat"
          onConfirm={handleClearChat}
          onCancel={() => setIsClearConfirmOpen(false)}
        />
      )}

      {retryingMessage && (
        <ConfirmModal
          title="Send again?"
          message={
            retryingMessage.status === "failed"
              ? `This message wasn't delivered${retryingMessage.error ? ` (${retryingMessage.error})` : ""}. Send it to ${chat.name} again?`
              : `This message hasn't been delivered yet. Send it to ${chat.name} again?`
          }
          confirmLabel={isRetrying ? "Sending..." : "Send again"}
          error={retryError}
          isConfirming={isRetrying}
          onConfirm={handleRetry}
          onCancel={() => setRetryingMessage(null)}
        />
      )}
    </div>
  );
}

const STATUS_LABELS: Record<string, string> = {
  sent: "Sent",
  delivered: "Delivered",
  read: "Read",
};

/**
 * Press-and-hold (touch) or right-click (mouse) handlers. Moving the finger
 * (scrolling) cancels the hold.
 */
function useLongPress(onLongPress: () => void) {
  const timerRef = useRef<number | undefined>(undefined);
  const startRef = useRef<{ x: number; y: number } | null>(null);

  function cancel() {
    window.clearTimeout(timerRef.current);
    timerRef.current = undefined;
    startRef.current = null;
  }

  return {
    onPointerDown: (e: React.PointerEvent) => {
      if (e.pointerType === "mouse") return; // mice use right-click instead
      cancel();
      startRef.current = { x: e.clientX, y: e.clientY };
      timerRef.current = window.setTimeout(() => {
        cancel();
        onLongPress();
      }, LONG_PRESS_MS);
    },
    onPointerMove: (e: React.PointerEvent) => {
      const start = startRef.current;
      if (start && Math.hypot(e.clientX - start.x, e.clientY - start.y) > 10) cancel();
    },
    onPointerUp: cancel,
    onPointerCancel: cancel,
    onPointerLeave: cancel,
    onContextMenu: (e: React.MouseEvent) => {
      e.preventDefault();
      cancel();
      onLongPress();
    },
  };
}

function MessageBubble({
  phone,
  message,
  quoted,
  onQuoteClick,
  onRetry,
  onLongPress,
}: {
  phone: string;
  message: WhatsAppMessage;
  /** The message this one replies to (undefined `message` when it's no longer in the history). */
  quoted?: { message?: WhatsAppMessage; contactName: string };
  onQuoteClick: () => void;
  onRetry: () => void;
  onLongPress: () => void;
}) {
  const longPressHandlers = useLongPress(onLongPress);
  const isOut = message.direction === "out";
  const isTemplate = message.type === "template";
  const isFailed = message.status === "failed";
  const problem = isFailed
    ? `Not delivered${message.error ? `: ${message.error}` : ""}`
    : message.can_retry
      ? "Not delivered yet"
      : undefined;
  return (
    <div id={`wa-msg-${message.id}`} className={`wa-bubble-row${isOut ? " wa-bubble-row--out" : ""}`}>
      {isOut && message.can_retry && (
        <button
          type="button"
          className={`wa-retry${isFailed ? " wa-retry--failed" : ""}`}
          onClick={onRetry}
          aria-label={`${problem}. Try again`}
          title={`${problem} — tap to try again`}
        >
          <RotateCw size={13} />
        </button>
      )}
      <div
        className={`wa-bubble${isOut ? " wa-bubble--out" : ""}${isTemplate ? " wa-bubble--template" : ""}`}
        {...longPressHandlers}
      >
        {isTemplate && <div className="wa-bubble__label">Template message</div>}
        {quoted && (
          <button type="button" className="wa-quote" onClick={onQuoteClick} disabled={!quoted.message}>
            <span className="wa-quote__author">
              {quoted.message ? (quoted.message.direction === "out" ? "You" : quoted.contactName) : "Earlier message"}
            </span>
            <span className="wa-quote__text">{quoted.message ? quoteText(quoted.message) : "No longer in this chat's history"}</span>
          </button>
        )}
        {message.media && <WhatsAppMedia phone={phone} message={message} />}
        {message.template ? (
          <SentTemplate template={message.template} />
        ) : message.text && (
          <div className="wa-bubble__text" dir="auto">
            {message.text}
          </div>
        )}
        <div className="wa-bubble__meta" title={problem}>
          {new Date(message.timestamp).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}
          {isOut && isTemplate && message.status && !isFailed && (
            <span className="wa-bubble__status">{STATUS_LABELS[message.status] ?? message.status}</span>
          )}
          {isOut && <StatusTicks status={message.status} />}
        </div>
        {message.reaction && <span className="wa-bubble__reaction">{message.reaction}</span>}
      </div>
    </div>
  );
}
