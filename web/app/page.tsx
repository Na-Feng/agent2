'use client';

import React, { useState, useRef, useEffect, useCallback } from 'react';
import {
  Button,
  Input,
  Layout,
  message,
  Popconfirm,
  Progress,
  Tooltip,
  Spin,
} from 'antd';
import {
  PlusOutlined,
  DeleteOutlined,
  MessageOutlined,
  ClearOutlined,
  SearchOutlined,
} from '@ant-design/icons';
import { AppHeader } from '../components/AppHeader';
import { MessageList, type ChatMessageData } from '../components/ChatMessage';
import { PromptStarters } from '../components/PromptStarters';
import { ThinkingProcess, type ToolTraceItem, type ThinkingState } from '../components/ThinkingProcess';
import { CitationDrawer } from '../components/CitationDrawer';
import { ChatInput } from '../components/ChatInput';
import type { Citation } from '../components/CitationCard';

const { Content, Sider } = Layout;

interface SessionSummary {
  id: string;
  title: string;
  updatedAt: number;
  messageCount: number;
}

export default function ChatPage() {
  const [messages, setMessages] = useState<ChatMessageData[]>([]);
  const [input, setInput] = useState('');
  const [loading, setLoading] = useState(false);
  const [trace, setTrace] = useState<ToolTraceItem[]>([]);
  const [thinking, setThinking] = useState<ThinkingState>('idle');
  const [mode, setMode] = useState<'fast' | 'deep'>('fast');
  const [sessions, setSessions] = useState<SessionSummary[]>([]);
  const [sessionSearch, setSessionSearch] = useState('');
  const [hasMoreSessions, setHasMoreSessions] = useState(false);
  const [loadingSessions, setLoadingSessions] = useState(false);
  const [loadingMoreSessions, setLoadingMoreSessions] = useState(false);
  const searchTimerRef = useRef<NodeJS.Timeout | null>(null);
  const PAGE_SIZE = 25;

  const [activeSessionId, setActiveSessionId] = useState<string | null>(null);
  const [activeSessionTitle, setActiveSessionTitle] = useState<string>('新对话');
  const [selectedCitation, setSelectedCitation] = useState<Citation | null>(null);
  const [drawerOpen, setDrawerOpen] = useState(false);

  const [messageApi, contextHolder] = message.useMessage();
  const abortRef = useRef<AbortController | null>(null);
  // 上下文窗口用量（SSE context_usage 事件实时更新）
  const [ctxUsage, setCtxUsage] = useState<{ usedTokens: number; contextWindow: number; status: string } | null>(null);

  // 加载会话列表（支持重置与分页追加）
  const loadSessions = useCallback(
    async (reset = false, searchOverride?: string) => {
      const search = searchOverride !== undefined ? searchOverride : sessionSearch;
      if (reset) {
        setLoadingSessions(true);
      } else {
        setLoadingMoreSessions(true);
      }
      try {
        // 当 reset 时 offset 为 0；追加时以当前列表长度为 offset
        let offset = 0;
        if (!reset) {
          setSessions((cur) => {
            offset = cur.length;
            return cur;
          });
        }
        const queryParams = new URLSearchParams({
          limit: String(PAGE_SIZE),
          offset: String(offset),
        });
        if (search.trim()) {
          queryParams.set('search', search.trim());
        }

        const resp = await fetch(`/api/sessions?${queryParams.toString()}`);
        const data = (await resp.json()) as {
          sessions?: SessionSummary[];
          total?: number;
          hasMore?: boolean;
          error?: string;
        };
        if (data.error) throw new Error(data.error);

        const newItems = data.sessions ?? [];
        setSessions((prev) => (reset ? newItems : [...prev, ...newItems]));
        setHasMoreSessions(Boolean(data.hasMore));
      } catch {
        /* 忽略初次加载异常 */
      } finally {
        setLoadingSessions(false);
        setLoadingMoreSessions(false);
      }
    },
    [sessionSearch]
  );

  useEffect(() => {
    loadSessions(true, '');
  }, [loadSessions]);

  // 搜索输入防抖
  const handleSearchChange = (val: string) => {
    setSessionSearch(val);
    if (searchTimerRef.current) clearTimeout(searchTimerRef.current);
    searchTimerRef.current = setTimeout(() => {
      loadSessions(true, val);
    }, 300);
  };

  // 滚动触底懒加载
  const handleSessionScroll = (e: React.UIEvent<HTMLDivElement>) => {
    const { scrollTop, scrollHeight, clientHeight } = e.currentTarget;
    if (
      scrollHeight - scrollTop - clientHeight < 40 &&
      hasMoreSessions &&
      !loadingMoreSessions &&
      !loadingSessions
    ) {
      loadSessions(false);
    }
  };

  // 切换会话
  const switchSession = useCallback(
    async (sessionId: string) => {
      try {
        const resp = await fetch(`/api/sessions?id=${sessionId}`);
        const data = (await resp.json()) as {
          messages?: { role: string; content: string | null; toolCalls?: unknown[]; citations?: unknown[] }[];
          error?: string;
        };
        if (data.error) throw new Error(data.error);

        const history: ChatMessageData[] = (data.messages ?? [])
          .filter((m) => m.role === 'user' || m.role === 'assistant')
          // 跳过工具调用轮次（content 为空的 toolCalls 行）和空 assistant，避免渲染空气泡
          .filter((m) => m.role === 'user' || (m.content !== null && m.content !== '' && !(m.toolCalls && m.toolCalls.length > 0)))
          .map((m) => ({
            role: m.role as 'user' | 'assistant',
            content: m.content ?? '',
            citations: (m.citations as Citation[]) ?? undefined,
          }));

        setMessages(history);
        setActiveSessionId(sessionId);
        const cur = sessions.find((s) => s.id === sessionId);
        if (cur) setActiveSessionTitle(cur.title);
        setTrace([]);
        setThinking('idle');
      } catch (err) {
        messageApi.error(err instanceof Error ? err.message : '加载会话失败');
      }
    },
    [messageApi, sessions]
  );

  // 新建会话
  const newSession = () => {
    setMessages([]);
    setActiveSessionId(null);
    setActiveSessionTitle('新对话');
    setTrace([]);
    setThinking('idle');
    setCtxUsage(null);
  };

  // 删除会话
  const deleteSession = async (sessionId: string) => {
    try {
      const resp = await fetch(`/api/sessions?id=${sessionId}`, { method: 'DELETE' });
      const data = (await resp.json()) as { ok?: boolean; error?: string };
      if (data.error) throw new Error(data.error);
      messageApi.success('会话已删除');
      if (activeSessionId === sessionId) newSession();
      loadSessions(true);
    } catch (err) {
      messageApi.error(err instanceof Error ? err.message : '删除失败');
    }
  };

  // 发送消息
  async function handleSend(questionText?: string) {
    const question = (questionText ?? input).trim();
    if (!question || loading) return;

    setInput('');
    setLoading(true);
    setTrace([]);
    setThinking('searching');

    const controller = new AbortController();
    abortRef.current = controller;

    // 追加用户消息 + 空助手消息
    const userMsg: ChatMessageData = { role: 'user', content: question };
    const assistantMsg: ChatMessageData = { role: 'assistant', content: '', streaming: true };
    setMessages((prev) => [...prev, userMsg, assistantMsg]);

    if (!activeSessionId) {
      setActiveSessionTitle(question.slice(0, 20));
    }

    try {
      const resp = await fetch('/api/chat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          question,
          mode,
          sessionId: activeSessionId ?? undefined,
        }),
        signal: controller.signal,
      });

      if (!resp.ok || !resp.body) throw new Error(`HTTP ${resp.status}`);

      const reader = resp.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });

        const events = buffer.split('\n\n');
        buffer = events.pop() ?? '';
        for (const evt of events) {
          const line = evt.trim();
          if (!line.startsWith('data:')) continue;
          const payload = line.slice(5).trim();
          if (!payload) continue;

          try {
            const data = JSON.parse(payload) as
              | { type: 'text_delta'; delta: string }
              | { type: 'tool_start'; name: string; arguments: string }
              | { type: 'tool_end'; name: string; result: string; ok: boolean }
              | { type: 'citations'; citations: Citation[] }
              | { type: 'context_usage'; usedTokens: number; contextWindow: number; status: string; compacted?: boolean }
              | { type: 'complete'; queryId: string }
              | { type: 'session'; sessionId: string }
              | { type: 'error'; message: string };

            if (data.type === 'text_delta') {
              setThinking((prev) => (prev === 'done' ? prev : 'generating'));
              setMessages((prev) => {
                const copy = [...prev];
                const last = copy[copy.length - 1];
                copy[copy.length - 1] = { ...last, content: last.content + data.delta, streaming: true };
                return copy;
              });
            } else if (data.type === 'tool_start') {
              setThinking('searching');
              setTrace((prev) => [...prev, { name: data.name, arguments: data.arguments, ok: false }]);
            } else if (data.type === 'tool_end') {
              setThinking('found');
              setTrace((prev) => {
                const copy = [...prev];
                const last = copy[copy.length - 1];
                if (last) copy[copy.length - 1] = { ...last, ok: data.ok, result: data.result };
                return copy;
              });
            } else if (data.type === 'citations') {
              setMessages((prev) => {
                const copy = [...prev];
                copy[copy.length - 1] = { ...copy[copy.length - 1], citations: data.citations };
                return copy;
              });
            } else if (data.type === 'context_usage') {
              setCtxUsage({ usedTokens: data.usedTokens, contextWindow: data.contextWindow, status: data.status });
              if (data.compacted) {
                messageApi.info(`上下文接近上限，已压缩早期对话以继续`);
              }
            } else if (data.type === 'complete') {
              setThinking('done');
              setMessages((prev) => {
                const copy = [...prev];
                copy[copy.length - 1] = { ...copy[copy.length - 1], streaming: false };
                return copy;
              });
            } else if (data.type === 'session') {
              setActiveSessionId(data.sessionId);
              loadSessions(true);
            } else if (data.type === 'error') {
              setThinking('done');
              messageApi.error(data.message);
              setMessages((prev) => {
                const copy = [...prev];
                copy[copy.length - 1] = {
                  ...copy[copy.length - 1],
                  content: `${copy[copy.length - 1].content}\n\n⚠️ ${data.message}`,
                  streaming: false,
                };
                return copy;
              });
            }
          } catch {
            /* 忽略不完整的分块 JSON */
          }
        }
      }
    } catch (err: unknown) {
      if ((err as Error).name !== 'AbortError') {
        messageApi.error(err instanceof Error ? err.message : '问答请求失败');
        setMessages((prev) => {
          const copy = [...prev];
          if (copy.length > 0) {
            copy[copy.length - 1] = {
              ...copy[copy.length - 1],
              content: `${copy[copy.length - 1].content}\n\n⚠️ 连接中断或请求失败`,
              streaming: false,
            };
          }
          return copy;
        });
      }
    } finally {
      setLoading(false);
      abortRef.current = null;
    }
  }

  // 停止生成
  const handleStop = () => {
    if (abortRef.current) {
      abortRef.current.abort();
      abortRef.current = null;
      setLoading(false);
      setThinking('done');
      setMessages((prev) => {
        const copy = [...prev];
        if (copy.length > 0) {
          copy[copy.length - 1] = { ...copy[copy.length - 1], streaming: false };
        }
        return copy;
      });
      messageApi.info('已停止生成');
    }
  };

  // 重新生成上一条
  const handleRegenerateLast = () => {
    if (messages.length < 2) return;
    const lastUserMsg = messages[messages.length - 2];
    if (lastUserMsg && lastUserMsg.role === 'user') {
      setMessages((prev) => prev.slice(0, prev.length - 2));
      handleSend(lastUserMsg.content);
    }
  };

  // 打开引用详情
  const handleOpenCitation = (c: Citation) => {
    setSelectedCitation(c);
    setDrawerOpen(true);
  };

  return (
    <Layout style={{ height: '100vh', display: 'flex', flexDirection: 'column', background: '#fafafa' }}>
      {contextHolder}
      <AppHeader activeKey="chat" />

      <Layout style={{ flex: 1, overflow: 'hidden', background: '#fafafa' }}>
        {/* 左侧会话侧边栏（固定视窗高度，内部弹性布局） */}
        <Sider
          width={260}
          theme="light"
          style={{
            height: '100%',
            maxHeight: '100%',
            borderRight: '1px solid #e4e4e7',
            backgroundColor: '#ffffff',
            overflow: 'hidden',
          }}
        >
          <div
            style={{
              display: 'flex',
              flexDirection: 'column',
              height: '100%',
              width: '100%',
              overflow: 'hidden',
            }}
          >
            {/* 1. 新建对话按钮（固定在顶部，永不被挤出） */}
            <div style={{ padding: '14px 14px 10px', flexShrink: 0 }}>
              <Button
                type="primary"
                icon={<PlusOutlined />}
                block
                onClick={newSession}
                style={{
                  height: 36,
                  fontSize: 13,
                  fontWeight: 600,
                  background: '#09090b',
                  color: '#ffffff',
                  border: 'none',
                }}
              >
                新建对话
              </Button>
            </div>

            {/* 2. 会话搜索（固定在顶部，永不被挤出） */}
            <div style={{ padding: '0 14px 10px', flexShrink: 0 }}>
              <Input
                prefix={<SearchOutlined style={{ color: '#a1a1aa' }} />}
                placeholder="搜索历史会话..."
                value={sessionSearch}
                onChange={(e) => handleSearchChange(e.target.value)}
                allowClear
                size="small"
                style={{ borderRadius: 6, borderColor: '#e4e4e7' }}
              />
            </div>

            {/* 3. 会话列表（独立内部滚动 + 触底懒加载） */}
            <div
              onScroll={handleSessionScroll}
              style={{
                flex: 1,
                minHeight: 0,
                overflowY: 'auto',
                padding: '0 8px 10px',
              }}
            >
              {loadingSessions && sessions.length === 0 ? (
                <div style={{ textAlign: 'center', padding: '32px 16px', color: '#a1a1aa' }}>
                  <Spin size="small" />
                  <div style={{ fontSize: 12, marginTop: 8 }}>加载会话中...</div>
                </div>
              ) : (
                <>
                  {sessions.map((s) => {
                    const isActive = activeSessionId === s.id;
                    return (
                      <div
                        key={s.id}
                        onClick={() => switchSession(s.id)}
                        style={{
                          cursor: 'pointer',
                          background: isActive ? '#f4f4f5' : 'transparent',
                          border: isActive ? '1px solid #e4e4e7' : '1px solid transparent',
                          borderRadius: 6,
                          padding: '8px 10px',
                          marginBottom: 3,
                          display: 'flex',
                          justifyContent: 'space-between',
                          alignItems: 'center',
                          transition: 'all 0.15s ease',
                        }}
                        onMouseEnter={(e) => {
                          if (!isActive) e.currentTarget.style.background = '#fafafa';
                        }}
                        onMouseLeave={(e) => {
                          if (!isActive) e.currentTarget.style.background = 'transparent';
                        }}
                      >
                        <div style={{ overflow: 'hidden', flex: 1, marginRight: 8 }}>
                          <div
                            style={{
                              fontSize: 13,
                              fontWeight: isActive ? 600 : 500,
                              color: '#09090b',
                              whiteSpace: 'nowrap',
                              overflow: 'hidden',
                              textOverflow: 'ellipsis',
                              display: 'flex',
                              alignItems: 'center',
                              gap: 6,
                            }}
                          >
                            <MessageOutlined style={{ fontSize: 12, color: isActive ? '#09090b' : '#a1a1aa' }} />
                            <span>{s.title}</span>
                          </div>
                          <div style={{ fontSize: 11, color: '#a1a1aa', marginTop: 2 }}>
                            {new Date(s.updatedAt).toLocaleDateString()} · {s.messageCount} 条对话
                          </div>
                        </div>

                        <Popconfirm
                          title="删除会话"
                          description="确认删除该历史会话？"
                          onConfirm={(e) => {
                            e?.stopPropagation();
                            deleteSession(s.id);
                          }}
                          onCancel={(e) => e?.stopPropagation()}
                          okText="删除"
                          cancelText="取消"
                        >
                          <Button
                            size="small"
                            type="text"
                            icon={<DeleteOutlined />}
                            onClick={(e) => e.stopPropagation()}
                            style={{ opacity: 0.4, height: 22, width: 22, padding: 0, color: '#71717a' }}
                            onMouseEnter={(e) => (e.currentTarget.style.opacity = '1')}
                            onMouseLeave={(e) => (e.currentTarget.style.opacity = '0.4')}
                          />
                        </Popconfirm>
                      </div>
                    );
                  })}

                  {/* 触底加载中提示 */}
                  {loadingMoreSessions && (
                    <div style={{ textAlign: 'center', padding: '10px 0', color: '#a1a1aa' }}>
                      <Spin size="small" />
                    </div>
                  )}

                  {/* 全部加载完毕提示 */}
                  {!hasMoreSessions && sessions.length > 0 && (
                    <div style={{ textAlign: 'center', color: '#a1a1aa', fontSize: 11, padding: '12px 0 4px' }}>
                      — 已加载全部会话 —
                    </div>
                  )}

                  {sessions.length === 0 && !loadingSessions && (
                    <div style={{ textAlign: 'center', color: '#a1a1aa', padding: '32px 16px', fontSize: 12 }}>
                      暂无会话记录
                    </div>
                  )}
                </>
              )}
            </div>

            {/* 4. Sider Footer（固定在底部） */}
            <div
              style={{
                flexShrink: 0,
                padding: '10px 14px',
                borderTop: '1px solid #e4e4e7',
                fontSize: 11,
                color: '#71717a',
                display: 'flex',
                justifyContent: 'space-between',
                alignItems: 'center',
                background: '#fafafa',
              }}
            >
              <span>SQLite 向量引擎</span>
              <span style={{ color: '#09090b', fontWeight: 500 }}>● 在线</span>
            </div>
          </div>
        </Sider>

        {/* 右侧主对话区 */}
        <Layout style={{ display: 'flex', flexDirection: 'column', backgroundColor: '#fafafa' }}>
          {/* Top Bar for active session */}
          <div
            style={{
              height: 44,
              background: '#ffffff',
              borderBottom: '1px solid #e4e4e7',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              padding: '0 20px',
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <span style={{ fontSize: 13, fontWeight: 600, color: '#09090b' }}>
                {activeSessionTitle}
              </span>
              {activeSessionId && (
                <span
                  style={{
                    fontSize: 10,
                    padding: '1px 5px',
                    borderRadius: 4,
                    background: '#f4f4f5',
                    color: '#71717a',
                    border: '1px solid #e4e4e7',
                  }}
                >
                  ID: {activeSessionId.slice(0, 8)}
                </span>
              )}
            </div>

            <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
              {messages.length > 0 && (
                <Tooltip title="清空当前屏幕对话">
                  <Button
                    type="text"
                    size="small"
                    icon={<ClearOutlined />}
                    onClick={newSession}
                    style={{ color: '#71717a', fontSize: 12 }}
                  >
                    清空对话
                  </Button>
                </Tooltip>
              )}
            </div>
          </div>

          {/* Message Stream Area */}
          <Content
            style={{
              flex: 1,
              overflowY: 'auto',
              display: 'flex',
              flexDirection: 'column',
              padding: '0 20px',
            }}
          >
            <div style={{ maxWidth: 840, width: '100%', margin: '0 auto', flex: 1, display: 'flex', flexDirection: 'column' }}>
              {messages.length === 0 ? (
                <PromptStarters onSelect={(p) => handleSend(p)} />
              ) : (
                <>
                  <MessageList
                    messages={messages}
                    onOpenCitation={handleOpenCitation}
                    onRegenerateLast={handleRegenerateLast}
                  />
                  {/* 思考过程卡片 */}
                  <ThinkingProcess thinking={thinking} trace={trace} loading={loading} />
                </>
              )}
            </div>
          </Content>

          {/* Bottom Floating Input Box */}
          <div style={{ padding: '12px 20px 16px', background: 'transparent' }}>
            {/* 上下文窗口用量指示器（SSE context_usage 实时更新） */}
            {ctxUsage && (
              <div
                style={{
                  maxWidth: 840,
                  width: '100%',
                  margin: '0 auto 6px',
                  display: 'flex',
                  alignItems: 'center',
                  gap: 8,
                  fontSize: 12,
                  color: '#71717a',
                  padding: '0 4px',
                }}
              >
                <Tooltip title={`上下文窗口用量：${ctxUsage.usedTokens} / ${ctxUsage.contextWindow} tokens。超过 80% 会自动压缩早期对话，超过 95% 建议新开会话。`}>
                  <Progress
                    percent={Math.min(100, Math.round((ctxUsage.usedTokens / Math.max(1, ctxUsage.contextWindow)) * 100))}
                    size="small"
                    showInfo={false}
                    strokeColor={ctxUsage.status === 'ok' ? '#52c41a' : ctxUsage.status === 'compress' ? '#faad14' : '#ff4d4f'}
                    style={{ width: 90, margin: 0 }}
                  />
                  <span>
                    上下文 {(ctxUsage.usedTokens / 1000).toFixed(1)}k / {(ctxUsage.contextWindow / 1000).toFixed(0)}k
                    {ctxUsage.status === 'compress' ? '（已压缩）' : ctxUsage.status === 'reject' ? '（接近上限，建议新开会话）' : ''}
                  </span>
                </Tooltip>
              </div>
            )}
            <ChatInput
              value={input}
              onChange={setInput}
              onSend={handleSend}
              onStop={handleStop}
              loading={loading}
              mode={mode}
              onModeChange={setMode}
            />
          </div>
        </Layout>
      </Layout>

      {/* 证据切片详情抽屉 */}
      <CitationDrawer
        citation={selectedCitation}
        open={drawerOpen}
        onClose={() => setDrawerOpen(false)}
      />
    </Layout>
  );
}
