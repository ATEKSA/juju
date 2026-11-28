import { useEffect, useRef, useState } from "react";
import {
  Bot,
  Check,
  CheckCircle2,
  Code2,
  Download,
  Eye,
  FileText,
  Folder,
  PanelRightClose,
  PanelRightOpen,
  Play,
  RefreshCw,
  Save,
  Send,
  ShieldAlert,
  X
} from "lucide-react";
import type { EngineRuntimeState, ModelSpec, PendingToolApproval, WorkspaceNode } from "@simple/shared";
import { api, streamChatCompletion } from "../api";
import { MarkdownBody } from "./MarkdownBody";

interface ChatMessage {
  id: string;
  role: "user" | "assistant";
  content: string;
  thinking?: string;
  approvalId?: string;
}

interface Props {
  activeModelId: string;
  models: ModelSpec[];
  engine: EngineRuntimeState;
  onInstallRuntime: (backend: "vulkan" | "cuda" | "cpu") => void;
  onDownloadModel: (modelId: string) => void;
  onLaunchModel: (modelId: string) => void;
  onOpenTab: (tab: "models" | "connect") => void;
}

export function StudioView({
  activeModelId,
  models,
  engine,
  onInstallRuntime,
  onDownloadModel,
  onLaunchModel,
  onOpenTab
}: Props) {
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [input, setInput] = useState("");
  const [streaming, setStreaming] = useState(false);
  const [agentMode, setAgentMode] = useState(true);
  const [showDrawer, setShowDrawer] = useState(true);
  const [drawerTab, setDrawerTab] = useState<"preview" | "files" | "approvals">("preview");

  const [tree, setTree] = useState<WorkspaceNode[]>([]);
  const [workspaceRoot, setWorkspaceRoot] = useState("");
  const [selectedFile, setSelectedFile] = useState<string>("index.html");
  const [fileContent, setFileContent] = useState("");
  const [fileDirty, setFileDirty] = useState(false);
  const [saveNote, setSaveNote] = useState("");
  const [previewNonce, setPreviewNonce] = useState(1);
  const [approvals, setApprovals] = useState<PendingToolApproval[]>([]);

  const chatEndRef = useRef<HTMLDivElement>(null);

  const downloadedModels = models.filter((m) => Boolean(m.localPath));
  const isEngineReady = engine.status === "running";

  const loadWorkspace = async () => {
    try {
      const [treeRes, appRes] = await Promise.all([api.getWorkspaceTree(), api.getApprovals()]);
      setTree(treeRes.tree);
      setWorkspaceRoot(treeRes.root);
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

  const handleSend = async (customText?: string) => {
    const text = (customText ?? input).trim();
    if (!text || streaming) return;

    const userMsg: ChatMessage = { id: `u-${Date.now()}`, role: "user", content: text };
    const assistantId = `a-${Date.now() + 1}`;
    const nextHistory = [...messages, userMsg];

    setMessages([...nextHistory, { id: assistantId, role: "assistant", content: "", thinking: "" }]);
    setInput("");
    setStreaming(true);

    try {
      await streamChatCompletion({
        model: activeModelId,
        agentMode,
        messages: nextHistory.map((m) => ({ role: m.role, content: m.content })),
        onDelta: ({ content, thinking, approval }) => {
          setMessages((prev) =>
            prev.map((m) =>
              m.id === assistantId
                ? {
                    ...m,
                    content: m.content + (content ?? ""),
                    thinking: (m.thinking ?? "") + (thinking ?? ""),
                    approvalId: approval?.id ?? m.approvalId
                  }
                : m
            )
          );
          if (approval) {
            setApprovals((prev) => [approval, ...prev.filter((a) => a.id !== approval.id)]);
          }
        }
      });
    } catch (err) {
      setMessages((prev) =>
        prev.map((m) =>
          m.id === assistantId
            ? { ...m, content: `**Ошибка:** ${(err as Error).message}` }
            : m
        )
      );
    } finally {
      setStreaming(false);
    }
  };

  const handleApproval = async (id: string, decision: "approve" | "deny") => {
    const updated =
      decision === "approve" ? await api.approveAction(id) : await api.denyAction(id);
    setApprovals((prev) => prev.map((a) => (a.id === id ? updated : a)));
    if (decision === "approve") {
      await loadWorkspace();
      if (selectedFile) await openFile(selectedFile);
      setPreviewNonce((n) => n + 1);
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
    setSaveNote("Сохранено");
    setPreviewNonce((n) => n + 1);
    setTimeout(() => setSaveNote(""), 1800);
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

  return (
    <div className={`studio-split ${showDrawer ? "" : "chat-only"}`}>
      {/* Left: Chat + Setup Wizard + Agent Approvals */}
      <div className="chat-pane">
        <div className="chat-toolbar">
          <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
            <Bot size={15} color="var(--tier-vram)" />
            <span style={{ fontWeight: 600, fontSize: 13.5 }}>Локальный ИИ-чат</span>
            <span className={`pill ${isEngineReady ? "optimal" : "tight"}`}>
              {engine.status === "running" && (engine.activeModelName || "Запущен")}
              {engine.status === "starting" && "Загрузка весов в память..."}
              {engine.status === "stopped" && "Движок остановлен"}
              {engine.status === "error" && "Требуется настройка"}
            </span>
          </div>
          <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
            <button
              type="button"
              className={`btn sm ${agentMode ? "primary" : ""}`}
              onClick={() => setAgentMode((v) => !v)}
            >
              Агент: {agentMode ? "вкл" : "выкл"}
            </button>
            <button
              type="button"
              className="btn sm"
              onClick={() => setShowDrawer((v) => !v)}
              title={showDrawer ? "Скрыть воркспейс" : "Показать воркспейс"}
            >
              {showDrawer ? <PanelRightClose size={14} /> : <PanelRightOpen size={14} />}
            </button>
          </div>
        </div>

        <div className="chat-messages">
          {/* Honest 1-click Live Setup Card when no real model is running yet */}
          {!isEngineReady && (
            <div className="panel" style={{ maxWidth: 680 }}>
              <div className="panel-head" style={{ marginBottom: 10 }}>
                <div>
                  <h2 className="panel-title">Запуск реальной локальной нейросети</h2>
                  <div className="panel-sub">
                    Без заглушек: скачай движок и модель прямо здесь в 2 клика — всё сохранится локально на твоём ПК.
                  </div>
                </div>
              </div>

              <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
                {/* Step 1: llama-server */}
                <div className="setup-step">
                  <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 10, flexWrap: "wrap" }}>
                    <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                      {engine.llamaFound ? (
                        <CheckCircle2 size={16} color="var(--status-ok)" />
                      ) : (
                        <span className="pill">Шаг 1</span>
                      )}
                      <strong>Движок llama-server</strong>
                    </div>
                    {engine.llamaFound ? (
                      <span className="mono" style={{ fontSize: 12, color: "var(--status-ok)" }}>
                        Установлен
                      </span>
                    ) : (
                      <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                        <button
                          type="button"
                          className="btn sm primary"
                          onClick={() => onInstallRuntime("vulkan")}
                        >
                          <Download size={13} />
                          Скачать Vulkan (RTX / AMD / Intel)
                        </button>
                        <button
                          type="button"
                          className="btn sm"
                          onClick={() => onInstallRuntime("cuda")}
                        >
                          <Download size={13} />
                          Скачать CUDA (NVIDIA)
                        </button>
                      </div>
                    )}
                  </div>
                </div>

                {/* Step 2: GGUF Model */}
                <div className="setup-step">
                  <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 10, flexWrap: "wrap", marginBottom: 8 }}>
                    <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                      {downloadedModels.length > 0 ? (
                        <CheckCircle2 size={16} color="var(--status-ok)" />
                      ) : (
                        <span className="pill">Шаг 2</span>
                      )}
                      <strong>Веса модели (.gguf)</strong>
                    </div>
                    <button type="button" className="btn sm" onClick={() => onOpenTab("models")}>
                      Все модели и Hugging Face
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
                          Запустить {m.provider === "LM Studio" ? "[LM Studio] " : ""}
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
                        Qwen3-4B (2.5 ГБ · быстрый старт)
                      </button>
                      <button
                        type="button"
                        className="btn sm"
                        onClick={() => onDownloadModel("qwen2-5-coder-7b-q4")}
                      >
                        <Download size={13} />
                        Qwen2.5-Coder-7B (4.7 ГБ)
                      </button>
                      <button
                        type="button"
                        className="btn sm"
                        onClick={() => onDownloadModel("qwen3-30b-a3b-q4")}
                      >
                        <Download size={13} />
                        Qwen3-30B-A3B MoE (18.6 ГБ)
                      </button>
                    </div>
                  )}
                </div>

                <div style={{ fontSize: 12.5, color: "var(--ink-subtle)" }}>
                  Уже установлен Ollama или LM Studio?{" "}
                  <button
                    type="button"
                    className="link-btn"
                    onClick={() => onOpenTab("connect")}
                  >
                    Подключить внешний локальный сервер
                  </button>
                </div>
              </div>
            </div>
          )}

          {messages.map((msg) => {
            const linkedApproval = msg.approvalId
              ? approvals.find((a) => a.id === msg.approvalId)
              : undefined;

            return (
              <div key={msg.id} className={`msg ${msg.role}`}>
                <div className="msg-role">
                  <span>{msg.role === "user" ? "Вы" : engine.activeModelName ?? "Локальная модель"}</span>
                </div>

                {msg.thinking && (
                  <details className="thinking-box">
                    <summary>Ход рассуждений</summary>
                    <div style={{ marginTop: 6, whiteSpace: "pre-wrap" }}>{msg.thinking}</div>
                  </details>
                )}

                <div className="msg-body">
                  {msg.role === "user" ? (
                    msg.content
                  ) : (
                    <MarkdownBody
                      text={msg.content || (streaming ? "Генерирую ответ..." : "")}
                      onApplyHtml={(html) => void handleApplyHtmlQuick(html)}
                    />
                  )}
                </div>

                {linkedApproval && (
                  <div className={`approval-card ${linkedApproval.status}`}>
                    <div style={{ display: "flex", justifyContent: "space-between", gap: 8 }}>
                      <strong style={{ fontSize: 13, display: "inline-flex", alignItems: "center", gap: 6 }}>
                        <ShieldAlert size={14} color="var(--tier-ram)" />
                        Запрос агента: {linkedApproval.summary}
                      </strong>
                      <span className="mono" style={{ fontSize: 11.5, color: "var(--ink-subtle)" }}>
                        {linkedApproval.toolName}
                      </span>
                    </div>
                    <div className="mono" style={{ fontSize: 12, color: "var(--ink-muted)" }}>
                      Цель: {String(linkedApproval.args.path ?? linkedApproval.args.command ?? "")}
                    </div>
                    {linkedApproval.status === "pending" ? (
                      <div className="approval-actions">
                        <button
                          type="button"
                          className="btn sm primary"
                          onClick={() => void handleApproval(linkedApproval.id, "approve")}
                        >
                          <Check size={13} />
                          Подтвердить и применить
                        </button>
                        <button
                          type="button"
                          className="btn sm danger"
                          onClick={() => void handleApproval(linkedApproval.id, "deny")}
                        >
                          <X size={13} />
                          Отклонить
                        </button>
                      </div>
                    ) : (
                      <div style={{ fontSize: 12.5, color: "var(--status-ok)" }}>
                        {linkedApproval.result}
                      </div>
                    )}
                  </div>
                )}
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
                onClick={() => void handleSend("Создай красивый интерактивный таймер Помодоро в index.html")}
              >
                Создать таймер в index.html
              </button>
              <button
                type="button"
                className="btn sm"
                onClick={() => void handleSend("Сделай мини-игру Змейка на HTML5 Canvas в index.html")}
              >
                Сделать Змейку в index.html
              </button>
            </div>
          )}
          <div className="composer-row">
            <textarea
              className="composer-input"
              placeholder={
                isEngineReady
                  ? "Напиши задачу для живой локальной нейросети (Enter — отправить)..."
                  : "Сначала установи llama-server и запусти модель выше (или подключи Ollama)..."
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
            <button
              type="button"
              className="btn primary"
              style={{ height: 44 }}
              disabled={streaming || !input.trim() || !isEngineReady}
              onClick={() => void handleSend()}
            >
              <Send size={14} />
              Отправить
            </button>
          </div>
        </div>
      </div>

      {/* Right: Live Preview + Workspace Files + Approvals */}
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
                Превью
              </button>
              <button
                type="button"
                className={`tab-btn ${drawerTab === "files" ? "active" : ""}`}
                onClick={() => setDrawerTab("files")}
              >
                <Code2 size={13} style={{ marginRight: 5, verticalAlign: -2 }} />
                Файлы
              </button>
              <button
                type="button"
                className={`tab-btn ${drawerTab === "approvals" ? "active" : ""}`}
                onClick={() => setDrawerTab("approvals")}
              >
                Действия{pendingCount > 0 ? ` (${pendingCount})` : ""}
              </button>
            </div>
            {drawerTab === "preview" && (
              <button
                type="button"
                className="btn sm"
                onClick={() => setPreviewNonce((n) => n + 1)}
                title="Обновить превью"
              >
                <RefreshCw size={13} />
                Обновить
              </button>
            )}
          </div>

          {drawerTab === "preview" && (
            <iframe
              key={previewNonce}
              className="preview-frame"
              title="Live Preview воркспейса"
              src={`/api/workspace/preview/index.html?v=${previewNonce}`}
              sandbox="allow-scripts allow-forms"
            />
          )}

          {drawerTab === "files" && (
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
                  <span className="mono">{selectedFile}</span>
                  <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                    {saveNote && <span style={{ color: "var(--status-ok)" }}>{saveNote}</span>}
                    <button
                      type="button"
                      className="btn sm primary"
                      disabled={!fileDirty}
                      onClick={() => void handleSaveFile()}
                    >
                      <Save size={13} />
                      Сохранить файл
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
          )}

          {drawerTab === "approvals" && (
            <div className="page-scroll" style={{ padding: 14 }}>
              <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
                {approvals.length === 0 ? (
                  <div className="panel" style={{ color: "var(--ink-muted)" }}>
                    Агент ещё не запрашивал изменение файлов или запуск команд.
                  </div>
                ) : (
                  approvals.map((a) => (
                    <div key={a.id} className={`approval-card ${a.status}`}>
                      <div style={{ display: "flex", justifyContent: "space-between", gap: 8 }}>
                        <strong style={{ fontSize: 13 }}>{a.summary}</strong>
                        <span className="pill">{a.status}</span>
                      </div>
                      <div className="mono" style={{ fontSize: 12, color: "var(--ink-muted)" }}>
                        {a.toolName}: {String(a.args.path ?? a.args.command ?? "")}
                      </div>
                      {a.status === "pending" ? (
                        <div className="approval-actions">
                          <button
                            type="button"
                            className="btn sm primary"
                            onClick={() => void handleApproval(a.id, "approve")}
                          >
                            Подтвердить
                          </button>
                          <button
                            type="button"
                            className="btn sm danger"
                            onClick={() => void handleApproval(a.id, "deny")}
                          >
                            Отклонить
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
