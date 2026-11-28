import { useEffect, useRef, useState } from "react";
import {
  Bot,
  Brain,
  Check,
  CheckCircle2,
  Code2,
  Cpu,
  Download,
  ExternalLink,
  Eye,
  FileText,
  Folder,
  FolderOpen,
  MessageSquarePlus,
  PanelLeftClose,
  PanelLeftOpen,
  PanelRightClose,
  PanelRightOpen,
  Play,
  RefreshCw,
  Save,
  Search,
  Send,
  ShieldAlert,
  Square,
  Trash2,
  Wifi,
  Wrench,
  X,
  Youtube,
  Zap
} from "lucide-react";
import type {
  EngineRuntimeState,
  ModelSpec,
  PendingToolApproval,
  SavedChatMessage,
  SavedChatSession,
  WorkspaceNode
} from "@simple/shared";
import { api, streamChatCompletion, type YouTubeSearchItem } from "../api";
import { tr, type Lang } from "../i18n";
import { MarkdownBody } from "./MarkdownBody";

interface Props {
  lang: Lang;
  activeModelId: string;
  models: ModelSpec[];
  engine: EngineRuntimeState;
  initialChats: SavedChatSession[];
  onChatsChanged: (chats: SavedChatSession[]) => void;
  onInstallRuntime: (backend: "vulkan" | "cuda" | "cpu") => void;
  onDownloadModel: (modelId: string) => void;
  onLaunchModel: (modelId: string) => void;
  onSelectPeerModel: (modelId: string) => void;
  onRefreshPeerModels: () => void;
  onOpenTab: (tab: "models" | "connect") => void;
}

export function StudioView({
  lang,
  activeModelId,
  models,
  engine,
  initialChats,
  onChatsChanged,
  onInstallRuntime,
  onDownloadModel,
  onLaunchModel,
  onSelectPeerModel,
  onRefreshPeerModels,
  onOpenTab
}: Props) {
  const [chats, setChats] = useState<SavedChatSession[]>(initialChats);
  const [activeChatId, setActiveChatId] = useState<string | null>(initialChats[0]?.id ?? null);
  const [messages, setMessages] = useState<SavedChatMessage[]>(initialChats[0]?.messages ?? []);
  const [input, setInput] = useState("");
  const [streaming, setStreaming] = useState(false);
  const [agentMode, setAgentMode] = useState(true);
  const [autoPcAgent, setAutoPcAgent] = useState(true);
  const [fastMode, setFastMode] = useState(false);
  const [showSidebar, setShowSidebar] = useState(true);
  const [showDrawer, setShowDrawer] = useState(true);
  const [drawerTab, setDrawerTab] = useState<"preview" | "youtube" | "files" | "approvals">("preview");
  const abortRef = useRef<AbortController | null>(null);

  // Workspace
  const [tree, setTree] = useState<WorkspaceNode[]>([]);
  const [workspaceRoot, setWorkspaceRoot] = useState("");
  const [workspaceInput, setWorkspaceInput] = useState("");
  const [workspaceErr, setWorkspaceErr] = useState<string | null>(null);
  const [selectedFile, setSelectedFile] = useState<string>("index.html");
  const [fileContent, setFileContent] = useState("");
  const [fileDirty, setFileDirty] = useState(false);
  const [saveNote, setSaveNote] = useState("");
  const [previewNonce, setPreviewNonce] = useState(1);
  const [approvals, setApprovals] = useState<PendingToolApproval[]>([]);

  // YouTube & Web Drawer
  const [ytQuery, setYtQuery] = useState("");
  const [ytResults, setYtResults] = useState<YouTubeSearchItem[]>([]);
  const [ytEmbedUrl, setYtEmbedUrl] = useState<string | null>(null);
  const [ytLoading, setYtLoading] = useState(false);
  const [ytErr, setYtErr] = useState<string | null>(null);

  const chatEndRef = useRef<HTMLDivElement>(null);

  const downloadedModels = models.filter((m) => Boolean(m.localPath));
  const isEngineReady = engine.status === "running";

  useEffect(() => {
    setChats(initialChats);
  }, [initialChats]);

  const loadWorkspace = async () => {
    try {
      const [treeRes, appRes] = await Promise.all([api.getWorkspaceTree(), api.getApprovals()]);
      setTree(treeRes.tree);
      setWorkspaceRoot(treeRes.root);
      setWorkspaceInput(treeRes.root);
      setApprovals(appRes.approvals);
    } catch {
      // ignore
    }
  };

  const openFile = async (relPath: string) => {
    try {
      const file = await api.readWorkspaceFile(relPath);
      setSelectedFile(file.path);
      setFileContent(file.content);
      setFileDirty(false);
    } catch {
      // ignore
    }
  };

  useEffect(() => {
    void loadWorkspace();
    void openFile("index.html");
  }, []);

  useEffect(() => {
    chatEndRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [messages]);

  const persistSession = async (
    chatId: string | null,
    nextMsgs: SavedChatMessage[],
    firstPrompt?: string
  ): Promise<string> => {
    const existing = chatId ? chats.find((c) => c.id === chatId) : undefined;
    const autoTitle =
      existing && existing.title !== "Новый чат" && existing.title !== "New chat"
        ? existing.title
        : (firstPrompt || nextMsgs[0]?.content || tr(lang, "newChat")).slice(0, 46);

    const res = await api.saveChat({
      id: chatId ?? undefined,
      title: autoTitle,
      modelId: activeModelId,
      createdAt: existing?.createdAt ?? Date.now(),
      messages: nextMsgs
    });
    setChats(res.chats);
    onChatsChanged(res.chats);
    setActiveChatId(res.chat.id);
    return res.chat.id;
  };

  const handleNewChat = async () => {
    if (streaming) return;
    const res = await api.saveChat({ title: tr(lang, "newChat"), modelId: activeModelId, messages: [] });
    setChats(res.chats);
    onChatsChanged(res.chats);
    setActiveChatId(res.chat.id);
    setMessages([]);
  };

  const handleSelectChat = (chat: SavedChatSession) => {
    if (streaming) return;
    setActiveChatId(chat.id);
    setMessages(chat.messages);
  };

  const handleDeleteChat = async (id: string) => {
    const res = await api.deleteChat(id);
    setChats(res.chats);
    onChatsChanged(res.chats);
    if (activeChatId === id) {
      const next = res.chats[0];
      setActiveChatId(next?.id ?? null);
      setMessages(next?.messages ?? []);
    }
  };

  const handleStopStreaming = () => {
    abortRef.current?.abort();
    abortRef.current = null;
  };

  const handleSend = async (customText?: string) => {
    const text = (customText ?? input).trim();
    if (!text || streaming) return;

    const now = Date.now();
    const userMsg: SavedChatMessage = { id: `u-${now}`, role: "user", content: text, createdAt: now };
    const assistantId = `a-${now + 1}`;
    const baseHistory = [...messages, userMsg];
    const draftAssistant: SavedChatMessage = {
      id: assistantId,
      role: "assistant",
      content: "",
      thinking: "",
      toolLog: [],
      approvalIds: [],
      createdAt: now + 1
    };

    let currentMsgs = [...baseHistory, draftAssistant];
    setMessages(currentMsgs);
    if (!customText) setInput("");
    setStreaming(true);

    const ctrl = new AbortController();
    abortRef.current = ctrl;

    let currentChatId = activeChatId;
    try {
      currentChatId = await persistSession(currentChatId, baseHistory, text);
    } catch {
      // continue even if disk save fails
    }

    let touchedFiles = false;
    try {
      await streamChatCompletion({
        model: engine.mode === "remote-peer" && engine.activeModelId ? engine.activeModelId : activeModelId,
        agentMode,
        autoPcAgent: agentMode && autoPcAgent,
        fastMode,
        uiLang: lang,
        signal: ctrl.signal,
        messages: baseHistory.map((m) => ({ role: m.role, content: m.content })),
        onDelta: ({ content, thinking, stats, approval, toolEvent, youtubeEmbedUrl }) => {
          if (toolEvent && ["write_file", "edit_file", "delete_file", "move_file"].includes(toolEvent.tool)) {
            touchedFiles = true;
          }
          currentMsgs = currentMsgs.map((m) =>
            m.id === assistantId
              ? {
                  ...m,
                  content: m.content + (content ?? ""),
                  thinking: (m.thinking ?? "") + (thinking ?? ""),
                  stats: stats ?? m.stats,
                  approvalId: approval?.id ?? m.approvalId,
                  approvalIds: approval
                    ? [...(m.approvalIds ?? []), approval.id]
                    : m.approvalIds,
                  youtubeEmbedUrl: youtubeEmbedUrl ?? m.youtubeEmbedUrl,
                  toolLog: toolEvent ? [...(m.toolLog ?? []), toolEvent] : m.toolLog
                }
              : m
          );
          setMessages(currentMsgs);

          if (approval) {
            setApprovals((prev) => [approval, ...prev.filter((a) => a.id !== approval.id)]);
          }
          if (youtubeEmbedUrl) {
            setYtEmbedUrl(youtubeEmbedUrl);
            setShowDrawer(true);
            setDrawerTab("youtube");
          }
        }
      });
    } catch (err) {
      const e = err as Error;
      if (e.name !== "AbortError") {
        currentMsgs = currentMsgs.map((m) =>
          m.id === assistantId
            ? { ...m, content: m.content ? `${m.content}\n\n**Error:** ${e.message}` : `**Error:** ${e.message}` }
            : m
        );
        setMessages(currentMsgs);
      }
    } finally {
      abortRef.current = null;
      setStreaming(false);
      if (touchedFiles) {
        void loadWorkspace();
        if (selectedFile) void openFile(selectedFile);
        setPreviewNonce((n) => n + 1);
      }
      void persistSession(currentChatId, currentMsgs, text).catch(() => undefined);
    }
  };

  const handleApproval = async (id: string, decision: "approve" | "deny", continueWithAi = true) => {
    const updated =
      decision === "approve" ? await api.approveAction(id) : await api.denyAction(id);
    setApprovals((prev) => prev.map((a) => (a.id === id ? updated : a)));
    if (decision === "approve") {
      await loadWorkspace();
      if (selectedFile) await openFile(selectedFile);
      setPreviewNonce((n) => n + 1);
      // Feed the real tool result back to the AI so the agent doesn't stop dead on errors or next steps!
      if (continueWithAi && isEngineReady && !streaming && updated.result) {
        const statusWord = updated.status === "failed" ? "ERROR" : "OK";
        const feedback =
          lang === "en"
            ? `[Tool result · ${updated.toolName} · ${statusWord}]\n${updated.result}\nContinue the task based on this output.`
            : `[Результат инструмента · ${updated.toolName} · ${statusWord}]\n${updated.result}\nПродолжи задачу с учётом этого вывода (если была ошибка — найди причину и исправь).`;
        void handleSend(feedback);
      }
    }
  };

  const handleApplyHtmlQuick = async (html: string) => {
    await api.writeWorkspaceFile("index.html", html);
    await openFile("index.html");
    setPreviewNonce((n) => n + 1);
    setDrawerTab("preview");
  };

  const handleSaveFile = async () => {
    if (!selectedFile) return;
    await api.writeWorkspaceFile(selectedFile, fileContent);
    setFileDirty(false);
    setSaveNote(tr(lang, "saved"));
    setPreviewNonce((n) => n + 1);
    setTimeout(() => setSaveNote(""), 1800);
  };

  const handleChangeWorkspaceRoot = async () => {
    if (!workspaceInput.trim()) return;
    setWorkspaceErr(null);
    try {
      const res = await api.setWorkspaceRoot(workspaceInput.trim());
      setWorkspaceRoot(res.root);
      setTree(res.tree);
      setSelectedFile("");
      setFileContent("");
    } catch (err) {
      setWorkspaceErr((err as Error).message);
    }
  };

  const handleYoutubeSearch = async () => {
    const q = ytQuery.trim();
    if (!q) return;
    setYtErr(null);

    // Direct YouTube link pasted? Embed immediately!
    const ytMatch = /(?:v=|youtu\.be\/|shorts\/)([a-zA-Z0-9_-]{11})/.exec(q);
    if (ytMatch) {
      setYtEmbedUrl(`https://www.youtube.com/embed/${ytMatch[1]}`);
      return;
    }

    setYtLoading(true);
    try {
      const res = await api.youtubeSearch(q);
      setYtResults(res.items);
      if (res.items[0]) setYtEmbedUrl(res.items[0].embedUrl);
    } catch (err) {
      setYtErr((err as Error).message);
    } finally {
      setYtLoading(false);
    }
  };

  const renderTree = (nodes: WorkspaceNode[], depth = 0) =>
    nodes.map((node) => (
      <div key={node.path}>
        {node.kind === "dir" ? (
          <>
            <div
              className="file-item"
              style={{ paddingLeft: 8 + depth * 12, cursor: "default", color: "var(--ink-subtle)" }}
            >
              <Folder size={13} />
              <span>{node.name}</span>
            </div>
            {node.children && renderTree(node.children, depth + 1)}
          </>
        ) : (
          <button
            type="button"
            className={`file-item ${selectedFile === node.path ? "active" : ""}`}
            style={{ paddingLeft: 8 + depth * 12 }}
            onClick={() => void openFile(node.path)}
          >
            <FileText size={13} />
            <span>{node.name}</span>
          </button>
        )}
      </div>
    ));

  const pendingCount = approvals.filter((a) => a.status === "pending").length;
  const gridClass =
    !showSidebar && !showDrawer
      ? "studio-3col chat-only"
      : !showSidebar
        ? "studio-3col no-sidebar"
        : !showDrawer
          ? "studio-3col no-drawer"
          : "studio-3col";

  return (
    <div className={gridClass}>
      {/* Left: Persistent Saved Chats Sidebar */}
      {showSidebar && (
        <aside className="chat-sidebar">
          <div className="chat-sidebar-head">
            <strong style={{ fontSize: 13 }}>{tr(lang, "chatsTitle")}</strong>
            <button type="button" className="btn sm primary" onClick={() => void handleNewChat()}>
              <MessageSquarePlus size={13} />
              {tr(lang, "newChat")}
            </button>
          </div>
          <div className="chat-hist-list">
            {chats.length === 0 ? (
              <div style={{ padding: 10, fontSize: 12, color: "var(--ink-subtle)" }}>
                {tr(lang, "noChats")}
              </div>
            ) : (
              chats.map((c) => (
                <div
                  key={c.id}
                  className={`chat-hist-item ${c.id === activeChatId ? "active" : ""}`}
                  onClick={() => handleSelectChat(c)}
                  role="button"
                  tabIndex={0}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") handleSelectChat(c);
                  }}
                >
                  <div style={{ minWidth: 0, flex: 1 }}>
                    <div className="chat-hist-title">{c.title}</div>
                    <div className="mono" style={{ fontSize: 10.5, color: "var(--ink-subtle)" }}>
                      {c.messages.length} msg
                    </div>
                  </div>
                  <button
                    type="button"
                    className="chat-hist-del"
                    onClick={(e) => {
                      e.stopPropagation();
                      void handleDeleteChat(c.id);
                    }}
                    title="Delete"
                  >
                    <Trash2 size={13} />
                  </button>
                </div>
              ))
            )}
          </div>
        </aside>
      )}

      {/* Center: Chat + Agent Approvals */}
      <div className="chat-pane">
        <div className="chat-toolbar">
          <div style={{ display: "flex", alignItems: "center", gap: 8, minWidth: 0, flexWrap: "wrap" }}>
            <button
              type="button"
              className="btn sm"
              onClick={() => setShowSidebar((v) => !v)}
              title={tr(lang, "chatsTitle")}
            >
              {showSidebar ? <PanelLeftClose size={14} /> : <PanelLeftOpen size={14} />}
            </button>
            <Bot size={15} color="var(--tier-vram)" />
            <span style={{ fontWeight: 600, fontSize: 13.5, whiteSpace: "nowrap" }}>
              {tr(lang, "localChatTitle")}
            </span>
            {engine.mode === "remote-peer" ? (
              <>
                <span className="pill ssd-stream" title={engine.remotePeerName ?? ""}>
                  <Wifi size={12} /> {tr(lang, "remoteBadge")}
                </span>
                {engine.remoteModels && engine.remoteModels.length > 0 ? (
                  <div style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
                    <select
                      className="select"
                      style={{ height: 27, padding: "2px 8px", fontSize: 12, maxWidth: 230 }}
                      value={engine.activeModelId ?? engine.remoteModels[0].id}
                      disabled={engine.status === "starting"}
                      onChange={(e) => onSelectPeerModel(e.target.value)}
                    >
                      {engine.remoteModels.map((rm) => (
                        <option key={rm.id} value={rm.id}>
                          {rm.provider === "LM Studio" ? "[LM] " : ""}
                          {rm.name} ({rm.fileSizeGb}G)
                        </option>
                      ))}
                    </select>
                    <button
                      type="button"
                      className="btn sm"
                      onClick={onRefreshPeerModels}
                      title={tr(lang, "refresh")}
                    >
                      <RefreshCw size={11} />
                    </button>
                  </div>
                ) : (
                  <span className={`pill ${isEngineReady ? "optimal" : "tight"}`}>
                    {engine.status === "starting"
                      ? tr(lang, "friendSwitching")
                      : engine.activeModelName || tr(lang, "engineRunning")}
                  </span>
                )}
              </>
            ) : (
              <span className={`pill ${isEngineReady ? "optimal" : "tight"}`}>
                {engine.status === "running" && (engine.activeModelName || tr(lang, "engineRunning"))}
                {engine.status === "starting" && tr(lang, "engineStarting")}
                {engine.status === "stopped" && tr(lang, "engineStopped")}
                {engine.status === "error" && tr(lang, "engineError")}
              </span>
            )}
          </div>

          <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
            <button
              type="button"
              className={`btn sm ${fastMode ? "primary" : ""}`}
              onClick={() => setFastMode((v) => !v)}
              title={
                lang === "en"
                  ? "Disable reasoning tokens for instant replies (OFF = show full thinking)"
                  : "Отключает длинные рассуждения для мгновенных ответов (ВЫКЛ = показывать рассуждения)"
              }
            >
              <Zap size={12} />
              {fastMode ? tr(lang, "fastOn") : tr(lang, "fastOff")}
            </button>
            <button
              type="button"
              className={`btn sm ${agentMode ? "primary" : ""}`}
              onClick={() => setAgentMode((v) => !v)}
            >
              {agentMode ? tr(lang, "agentOn") : tr(lang, "agentOff")}
            </button>
            {agentMode && (
              <button
                type="button"
                className={`btn sm ${autoPcAgent ? "accent" : ""}`}
                onClick={() => setAutoPcAgent((v) => !v)}
                title={
                  lang === "en"
                    ? "Allow the agent to run PowerShell, edit files, and open apps on YOUR PC autonomously (up to 10 steps)"
                    : "Разрешить агенту автономно выполнять PowerShell, работать с файлами и запускать программы на ТВОЁМ ПК (до 10 шагов)"
                }
              >
                <Cpu size={12} />
                {autoPcAgent ? tr(lang, "autoPcOn") : tr(lang, "autoPcOff")}
              </button>
            )}
            <button
              type="button"
              className="btn sm"
              onClick={() => setShowDrawer((v) => !v)}
            >
              {showDrawer ? <PanelRightClose size={14} /> : <PanelRightOpen size={14} />}
            </button>
          </div>
        </div>

        <div className="chat-messages">
          {!isEngineReady && (
            <div className="panel" style={{ maxWidth: 680 }}>
              <div className="panel-head" style={{ marginBottom: 10 }}>
                <div>
                  <h2 className="panel-title">{tr(lang, "setupTitle")}</h2>
                  <div className="panel-sub">{tr(lang, "setupDesc")}</div>
                </div>
              </div>

              <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
                <div className="setup-step">
                  <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 10, flexWrap: "wrap" }}>
                    <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                      {engine.llamaFound ? (
                        <CheckCircle2 size={16} color="var(--status-ok)" />
                      ) : (
                        <span className="pill">{tr(lang, "step1")}</span>
                      )}
                      <strong>{tr(lang, "engineLabel")}</strong>
                    </div>
                    {engine.llamaFound ? (
                      <span className="mono" style={{ fontSize: 12, color: "var(--status-ok)" }}>
                        {tr(lang, "installed")}
                      </span>
                    ) : (
                      <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                        <button
                          type="button"
                          className="btn sm primary"
                          onClick={() => onInstallRuntime("vulkan")}
                        >
                          <Download size={13} />
                          {tr(lang, "dlVulkan")}
                        </button>
                        <button
                          type="button"
                          className="btn sm"
                          onClick={() => onInstallRuntime("cuda")}
                        >
                          <Download size={13} />
                          {tr(lang, "dlCuda")}
                        </button>
                      </div>
                    )}
                  </div>
                </div>

                <div className="setup-step">
                  <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 10, flexWrap: "wrap", marginBottom: 8 }}>
                    <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                      {downloadedModels.length > 0 ? (
                        <CheckCircle2 size={16} color="var(--status-ok)" />
                      ) : (
                        <span className="pill">{tr(lang, "step2")}</span>
                      )}
                      <strong>{tr(lang, "weightsLabel")}</strong>
                    </div>
                    <button type="button" className="btn sm" onClick={() => onOpenTab("models")}>
                      {tr(lang, "allModelsBtn")}
                    </button>
                  </div>

                  {downloadedModels.length > 0 ? (
                    <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
                      {downloadedModels.map((m) => (
                        <button
                          key={m.id}
                          type="button"
                          className="btn sm primary"
                          disabled={!engine.llamaFound || engine.status === "starting"}
                          onClick={() => onLaunchModel(m.id)}
                        >
                          <Play size={13} />
                          {tr(lang, "launch")} {m.provider === "LM Studio" ? "[LM Studio] " : ""}
                          {m.name}
                        </button>
                      ))}
                    </div>
                  ) : (
                    <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
                      <button
                        type="button"
                        className="btn sm primary"
                        onClick={() => onDownloadModel("qwen3-4b-q4")}
                      >
                        <Download size={13} />
                        Qwen3-4B (2.5 GB)
                      </button>
                      <button
                        type="button"
                        className="btn sm"
                        onClick={() => onDownloadModel("qwen3-8b-q4")}
                      >
                        <Download size={13} />
                        Qwen3-8B (5.0 GB)
                      </button>
                      <button
                        type="button"
                        className="btn sm"
                        onClick={() => onDownloadModel("qwen3-30b-a3b-q4")}
                      >
                        <Download size={13} />
                        Qwen3-30B-A3B MoE (18.6 GB)
                      </button>
                    </div>
                  )}
                </div>

                <div style={{ fontSize: 12.5, color: "var(--ink-subtle)" }}>
                  {tr(lang, "connectFriendHint")}{" "}
                  <button
                    type="button"
                    className="link-btn"
                    onClick={() => onOpenTab("connect")}
                  >
                    {tr(lang, "connectFriendLink")}
                  </button>
                </div>
              </div>
            </div>
          )}

          {messages.map((msg, msgIdx) => {
            const isLatestStreaming = streaming && msgIdx === messages.length - 1 && msg.role === "assistant";
            const isActivelyThinking = Boolean(isLatestStreaming && msg.thinking && !msg.content);
            const linkedIds =
              msg.approvalIds && msg.approvalIds.length > 0
                ? msg.approvalIds
                : msg.approvalId
                  ? [msg.approvalId]
                  : [];
            const linkedApprovals = linkedIds
              .map((id) => approvals.find((a) => a.id === id))
              .filter((a): a is PendingToolApproval => Boolean(a));

            return (
              <div key={msg.id} className={`msg ${msg.role}`}>
                <div className="msg-role">
                  <span>
                    {msg.role === "user"
                      ? lang === "en"
                        ? "You"
                        : "Вы"
                      : engine.activeModelName ?? "SiMplE"}
                  </span>

                  {msg.role === "assistant" && msg.stats && (
                    <span className={`msg-stats mono ${isLatestStreaming ? "live" : ""}`}>
                      {isLatestStreaming && <span className="dot ok" style={{ marginRight: 0 }} />}
                      <span>
                        {msg.stats.totalTokens} {tr(lang, "tokUnit")}
                      </span>
                      {msg.stats.thinkingTokens > 0 && (
                        <span style={{ color: "#c4b5fd" }}>
                          ({msg.stats.thinkingTokens} {tr(lang, "thinkUnit")})
                        </span>
                      )}
                      <span>· {msg.stats.tokPerSec} tok/s</span>
                      <span>· {msg.stats.elapsedSec}s</span>
                      {msg.stats.promptTokens ? (
                        <span style={{ color: "var(--ink-subtle)" }}>
                          · ctx {msg.stats.promptTokens >= 1000
                            ? `${(msg.stats.promptTokens / 1000).toFixed(1)}K`
                            : msg.stats.promptTokens}
                        </span>
                      ) : null}
                    </span>
                  )}
                </div>

                {msg.toolLog && msg.toolLog.length > 0 && (
                  <div className="tool-pills">
                    {msg.toolLog.map((tl, idx) =>
                      tl.output ? (
                        <details key={idx} className={`tool-event-details ${tl.ok ? "ok" : "err"}`}>
                          <summary>
                            <Wrench size={11} />
                            <span>{tl.summary}</span>
                          </summary>
                          <pre className="tool-event-pre mono">{tl.output}</pre>
                        </details>
                      ) : (
                        <span key={idx} className={`tool-pill ${tl.ok ? "ok" : "err"}`}>
                          <Wrench size={11} />
                          {tl.summary}
                        </span>
                      )
                    )}
                  </div>
                )}

                {msg.thinking && (
                  <details
                    className={`thinking-box ${isActivelyThinking ? "live" : ""}`}
                    open={isActivelyThinking || (isLatestStreaming && !msg.stats?.done)}
                  >
                    <summary>
                      <Brain size={13} />
                      <span>
                        {isActivelyThinking ? tr(lang, "thinkingLive") : tr(lang, "thinkingTitle")}
                      </span>
                      {msg.stats && msg.stats.thinkingTokens > 0 && (
                        <span className="mono" style={{ fontSize: 11, color: "var(--ink-subtle)" }}>
                          · {msg.stats.thinkingTokens} {tr(lang, "tokUnit")}
                        </span>
                      )}
                    </summary>
                    <div style={{ marginTop: 7, whiteSpace: "pre-wrap", lineHeight: 1.55 }}>
                      {msg.thinking}
                    </div>
                  </details>
                )}

                <div className="msg-body">
                  {msg.role === "user" ? (
                    msg.content
                  ) : (
                    <MarkdownBody
                      text={msg.content || (isLatestStreaming ? (msg.thinking ? "" : "...") : "")}
                      onApplyHtml={(html) => void handleApplyHtmlQuick(html)}
                    />
                  )}
                </div>

                {linkedApprovals.map((linkedApproval) => (
                  <div key={linkedApproval.id} className={`approval-card ${linkedApproval.status}`}>
                    <div style={{ display: "flex", justifyContent: "space-between", gap: 8 }}>
                      <strong style={{ fontSize: 13, display: "inline-flex", alignItems: "center", gap: 6 }}>
                        <ShieldAlert
                          size={14}
                          color={linkedApproval.status === "failed" ? "var(--status-err)" : "var(--tier-ram)"}
                        />
                        {tr(lang, "agentRequest")}: {linkedApproval.summary}
                      </strong>
                      <span className="mono" style={{ fontSize: 11.5, color: "var(--ink-subtle)" }}>
                        {linkedApproval.toolName}
                      </span>
                    </div>
                    <div className="mono" style={{ fontSize: 12, color: "var(--ink-muted)" }}>
                      {String(
                        linkedApproval.args.path ??
                          linkedApproval.args.url ??
                          linkedApproval.args.command ??
                          linkedApproval.args.target ??
                          linkedApproval.args.from ??
                          ""
                      )}
                    </div>
                    {linkedApproval.status === "pending" ? (
                      <div className="approval-actions">
                        <button
                          type="button"
                          className="btn sm primary"
                          onClick={() => void handleApproval(linkedApproval.id, "approve")}
                        >
                          <Check size={13} />
                          {tr(lang, "approveBtn")}
                        </button>
                        <button
                          type="button"
                          className="btn sm danger"
                          onClick={() => void handleApproval(linkedApproval.id, "deny")}
                        >
                          <X size={13} />
                          {tr(lang, "denyBtn")}
                        </button>
                      </div>
                    ) : (
                      <div
                        className="mono"
                        style={{
                          fontSize: 12,
                          whiteSpace: "pre-wrap",
                          color:
                            linkedApproval.status === "failed"
                              ? "var(--status-err)"
                              : linkedApproval.status === "denied"
                                ? "var(--ink-subtle)"
                                : "var(--status-ok)"
                        }}
                      >
                        {linkedApproval.result}
                      </div>
                    )}
                  </div>
                ))}
              </div>
            );
          })}
          <div ref={chatEndRef} />
        </div>

        <div className="chat-composer">
          {isEngineReady && (
            <div className="quick-prompts">
              <button
                type="button"
                className="btn sm"
                onClick={() => void handleSend(tr(lang, "quickTimer"))}
              >
                {tr(lang, "quickTimer")}
              </button>
              <button
                type="button"
                className="btn sm"
                onClick={() => void handleSend(tr(lang, "quickYt"))}
              >
                <Youtube size={12} /> {tr(lang, "quickYt")}
              </button>
              <button
                type="button"
                className="btn sm"
                onClick={() => void handleSend(tr(lang, "quickFiles"))}
              >
                {tr(lang, "quickFiles")}
              </button>
            </div>
          )}
          <div className="composer-row">
            <textarea
              className="composer-input"
              placeholder={
                isEngineReady ? tr(lang, "chatPlaceholderReady") : tr(lang, "chatPlaceholderStopped")
              }
              value={input}
              onChange={(e) => setInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.shiftKey) {
                  e.preventDefault();
                  void handleSend();
                }
              }}
            />
            {streaming ? (
              <button
                type="button"
                className="btn danger"
                style={{ height: 44 }}
                onClick={handleStopStreaming}
              >
                <Square size={14} />
                {tr(lang, "stopGen")}
              </button>
            ) : (
              <button
                type="button"
                className="btn primary"
                style={{ height: 44 }}
                disabled={!input.trim() || !isEngineReady}
                onClick={() => void handleSend()}
              >
                <Send size={14} />
                {tr(lang, "send")}
              </button>
            )}
          </div>
        </div>
      </div>

      {/* Right: Live Preview + YouTube/Browser + Workspace Files + Approvals */}
      {showDrawer && (
        <div className="workspace-pane">
          <div className="tab-strip">
            <div className="tabs">
              <button
                type="button"
                className={`tab-btn ${drawerTab === "preview" ? "active" : ""}`}
                onClick={() => setDrawerTab("preview")}
              >
                <Eye size={13} style={{ marginRight: 5, verticalAlign: -2 }} />
                {tr(lang, "tabPreview")}
              </button>
              <button
                type="button"
                className={`tab-btn ${drawerTab === "youtube" ? "active" : ""}`}
                onClick={() => setDrawerTab("youtube")}
              >
                <Youtube size={13} style={{ marginRight: 5, verticalAlign: -2 }} />
                {tr(lang, "tabYoutube")}
              </button>
              <button
                type="button"
                className={`tab-btn ${drawerTab === "files" ? "active" : ""}`}
                onClick={() => setDrawerTab("files")}
              >
                <Code2 size={13} style={{ marginRight: 5, verticalAlign: -2 }} />
                {tr(lang, "tabFiles")}
              </button>
              <button
                type="button"
                className={`tab-btn ${drawerTab === "approvals" ? "active" : ""}`}
                onClick={() => setDrawerTab("approvals")}
              >
                {tr(lang, "tabActions")}
                {pendingCount > 0 ? ` (${pendingCount})` : ""}
              </button>
            </div>
            {drawerTab === "preview" && (
              <button
                type="button"
                className="btn sm"
                onClick={() => setPreviewNonce((n) => n + 1)}
              >
                <RefreshCw size={13} />
                {tr(lang, "refresh")}
              </button>
            )}
          </div>

          {drawerTab === "preview" && (
            <iframe
              key={previewNonce}
              className="preview-frame"
              title="Live Preview"
              src={`/api/workspace/preview/index.html?v=${previewNonce}`}
              sandbox="allow-scripts allow-forms"
            />
          )}

          {drawerTab === "youtube" && (
            <div className="yt-pane">
              <div style={{ display: "flex", gap: 6 }}>
                <input
                  className="input"
                  value={ytQuery}
                  onChange={(e) => setYtQuery(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") void handleYoutubeSearch();
                  }}
                  placeholder={tr(lang, "ytPlaceholder")}
                />
                <button
                  type="button"
                  className="btn primary"
                  disabled={ytLoading}
                  onClick={() => void handleYoutubeSearch()}
                >
                  <Search size={14} />
                  {tr(lang, "ytSearch")}
                </button>
              </div>

              {ytErr && <div className="alert-item err">{ytErr}</div>}

              {ytEmbedUrl && (
                <iframe
                  className="yt-player"
                  src={ytEmbedUrl}
                  title="YouTube Player"
                  allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture"
                  allowFullScreen
                />
              )}

              {ytResults.map((v) => (
                <div key={v.videoId} className="yt-card">
                  <div style={{ fontWeight: 600, fontSize: 13 }}>{v.title}</div>
                  <div className="mono" style={{ fontSize: 11.5, color: "var(--ink-subtle)" }}>
                    {v.channel} · {v.duration} {v.views ? `· ${v.views}` : ""}
                  </div>
                  <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                    <button
                      type="button"
                      className="btn sm primary"
                      onClick={() => setYtEmbedUrl(v.embedUrl)}
                    >
                      <Play size={12} /> Watch
                    </button>
                    <button
                      type="button"
                      className="btn sm"
                      onClick={() => void api.openBrowser(v.url)}
                    >
                      <ExternalLink size={12} /> {tr(lang, "ytOpenBrowser")}
                    </button>
                    <button
                      type="button"
                      className="btn sm"
                      disabled={!isEngineReady}
                      onClick={() =>
                        void handleSend(
                          lang === "en"
                            ? `Watch this YouTube video and summarize key points: ${v.url}`
                            : `Посмотри это видео на YouTube (youtube_watch) и сделай краткий пересказ: ${v.url}`
                        )
                      }
                    >
                      <Bot size={12} /> {tr(lang, "ytAskAi")}
                    </button>
                  </div>
                </div>
              ))}
            </div>
          )}

          {drawerTab === "files" && (
            <div style={{ flex: 1, display: "flex", flexDirection: "column", minHeight: 0 }}>
              {/* Workspace Folder Selector — lets Remote Friend GPU Agent see ANY local project folder! */}
              <div
                style={{
                  display: "flex",
                  gap: 6,
                  padding: "8px 10px",
                  borderBottom: "1px solid var(--border)",
                  background: "var(--bg-panel)"
                }}
              >
                <input
                  className="input mono"
                  style={{ fontSize: 12 }}
                  value={workspaceInput}
                  onChange={(e) => setWorkspaceInput(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") void handleChangeWorkspaceRoot();
                  }}
                  placeholder={tr(lang, "workspaceFolderPlaceholder")}
                />
                <button
                  type="button"
                  className="btn sm"
                  onClick={() => void handleChangeWorkspaceRoot()}
                >
                  <FolderOpen size={13} />
                  {tr(lang, "openFolder")}
                </button>
              </div>
              {workspaceErr && (
                <div className="alert-item err" style={{ margin: 8 }}>
                  {workspaceErr}
                </div>
              )}

              <div className="files-split">
                <div className="file-tree">
                  <div
                    className="mono"
                    style={{
                      fontSize: 11,
                      color: "var(--ink-subtle)",
                      padding: "4px 8px 8px",
                      overflow: "hidden",
                      textOverflow: "ellipsis"
                    }}
                    title={workspaceRoot}
                  >
                    {workspaceRoot.split(/[\\/]/).slice(-1)[0] || "workspace"}
                  </div>
                  {renderTree(tree)}
                </div>
                <div className="code-editor-wrap">
                  <div className="code-editor-bar">
                    <span className="mono">{selectedFile || "—"}</span>
                    <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                      {saveNote && <span style={{ color: "var(--status-ok)" }}>{saveNote}</span>}
                      <button
                        type="button"
                        className="btn sm primary"
                        disabled={!fileDirty || !selectedFile}
                        onClick={() => void handleSaveFile()}
                      >
                        <Save size={13} />
                        {tr(lang, "saveFile")}
                      </button>
                    </div>
                  </div>
                  <textarea
                    className="code-textarea"
                    value={fileContent}
                    spellCheck={false}
                    onChange={(e) => {
                      setFileContent(e.target.value);
                      setFileDirty(true);
                    }}
                    onKeyDown={(e) => {
                      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "s") {
                        e.preventDefault();
                        void handleSaveFile();
                      }
                    }}
                  />
                </div>
              </div>
            </div>
          )}

          {drawerTab === "approvals" && (
            <div className="page-scroll" style={{ padding: 14 }}>
              <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
                {approvals.length === 0 ? (
                  <div className="panel" style={{ color: "var(--ink-muted)" }}>
                    {lang === "en" ? "No agent actions yet." : "Агент ещё не запрашивал действия."}
                  </div>
                ) : (
                  approvals.map((a) => (
                    <div key={a.id} className={`approval-card ${a.status}`}>
                      <div style={{ display: "flex", justifyContent: "space-between", gap: 8 }}>
                        <strong style={{ fontSize: 13 }}>{a.summary}</strong>
                        <span className="pill">{a.status}</span>
                      </div>
                      <div className="mono" style={{ fontSize: 12, color: "var(--ink-muted)" }}>
                        {a.toolName}: {String(a.args.path ?? a.args.url ?? a.args.command ?? "")}
                      </div>
                      {a.status === "pending" ? (
                        <div className="approval-actions">
                          <button
                            type="button"
                            className="btn sm primary"
                            onClick={() => void handleApproval(a.id, "approve")}
                          >
                            {tr(lang, "approveBtn")}
                          </button>
                          <button
                            type="button"
                            className="btn sm danger"
                            onClick={() => void handleApproval(a.id, "deny")}
                          >
                            {tr(lang, "denyBtn")}
                          </button>
                        </div>
                      ) : (
                        <div style={{ fontSize: 12, color: "var(--ink-muted)" }}>{a.result}</div>
                      )}
                    </div>
                  ))
                )}
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
