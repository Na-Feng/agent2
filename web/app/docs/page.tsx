'use client';

import React, { useEffect, useState, useMemo } from 'react';
import {
  Button,
  Card,
  Input,
  Layout,
  Popconfirm,
  Select,
  Space,
  Table,
  Upload,
  message,
  Modal,
  Row,
  Col,
  Statistic,
  Radio,
  Tooltip,
} from 'antd';
import {
  UploadOutlined,
  DeleteOutlined,
  ReloadOutlined,
  FileTextOutlined,
  SearchOutlined,
  EyeOutlined,
  DatabaseOutlined,
  AppstoreOutlined,
  InboxOutlined,
  CompassOutlined,
} from '@ant-design/icons';
import { AppHeader } from '../../components/AppHeader';

const { Content } = Layout;

interface Doc {
  id: string;
  title: string;
  knowledgeBase: string;
  source: string;
  totalChunks: number;
  createdAt: string;
}

interface ChunkItem {
  id: string;
  docId: string;
  title: string;
  knowledgeBase: string;
  section: string | null;
  sectionPath: string[] | null;
  page: number | null;
  chunkIndex: number;
  content: string;
}

const KB_CATEGORIES = ['全部', '产品手册', '员工制度', '售后支持', '默认知识库'];

export default function DocsPage() {
  const [docs, setDocs] = useState<Doc[]>([]);
  const [loading, setLoading] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [knowledgeBase, setKnowledgeBase] = useState('产品手册');
  const [selectedCategory, setSelectedCategory] = useState('全部');
  const [searchText, setSearchText] = useState('');

  // 切片查看 Modal
  const [modalOpen, setModalOpen] = useState(false);
  const [modalDoc, setModalDoc] = useState<Doc | null>(null);
  const [modalChunks, setModalChunks] = useState<ChunkItem[]>([]);
  const [modalLoading, setModalLoading] = useState(false);

  const [messageApi, contextHolder] = message.useMessage();

  async function loadDocs() {
    setLoading(true);
    try {
      const resp = await fetch('/api/docs');
      const data = (await resp.json()) as { docs?: Doc[]; error?: string };
      if (data.error) throw new Error(data.error);
      setDocs(data.docs ?? []);
    } catch (err) {
      messageApi.error(err instanceof Error ? err.message : '加载文档失败');
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    loadDocs();
  }, []);

  async function handleUpload(file: File) {
    setUploading(true);
    try {
      const form = new FormData();
      form.append('file', file);
      form.append('knowledgeBase', knowledgeBase);
      // 上传 → 后台索引任务，轮询到 done（大文档 embedding 需数十秒）
      const resp = await fetch('/api/docs', { method: 'POST', body: form });
      const submitted = (await resp.json()) as { ok?: boolean; jobId?: string; error?: string };
      if (submitted.error || !submitted.jobId) throw new Error(submitted.error ?? '上传失败');

      const job = await new Promise<{ status: string; result?: { chunkCount: number; deduped: boolean; version: number; contextualizedChunks?: number; warnings: string[] }; error?: string }>((resolve, reject) => {
        const poll = async () => {
          try {
            const r = await fetch(`/api/docs?jobId=${submitted.jobId}`);
            const d = (await r.json()) as { job?: { status: string; result?: { chunkCount: number; deduped: boolean; version: number; warnings: string[] }; error?: string }; error?: string };
            if (d.error) throw new Error(d.error);
            if (!d.job) throw new Error('任务状态丢失');
            if (d.job.status === 'done') resolve(d.job);
            else if (d.job.status === 'error') reject(new Error(d.job.error ?? '索引失败'));
            else setTimeout(poll, 1000);
          } catch (err) {
            reject(err);
          }
        };
        void poll();
      });

      const res = job.result;
      if (res?.deduped) {
        messageApi.info(`内容已存在，跳过重复入库（${res.chunkCount} 个片段）`);
      } else {
        const ctx = res?.contextualizedChunks !== undefined ? `，语境增强 ${res.contextualizedChunks}/${res.chunkCount} 块` : '';
        messageApi.success(`索引完成：${res?.chunkCount ?? 0} 个片段（v${res?.version ?? 1}${ctx}${(res?.warnings?.length ?? 0) > 0 ? '，有质量告警' : ''}）`);
        for (const w of res?.warnings ?? []) messageApi.warning(w);
      }
      loadDocs();
      return true;
    } catch (err) {
      messageApi.error(err instanceof Error ? err.message : '上传失败');
      return false;
    } finally {
      setUploading(false);
    }
  }

  async function handleDelete(docId: string) {
    try {
      const resp = await fetch(`/api/docs?docId=${docId}`, { method: 'DELETE' });
      const data = (await resp.json()) as { ok?: boolean; error?: string };
      if (data.error) throw new Error(data.error);
      messageApi.success('文档已删除');
      loadDocs();
    } catch (err) {
      messageApi.error(err instanceof Error ? err.message : '删除失败');
    }
  }

  // 查看切片
  async function handleViewChunks(doc: Doc) {
    setModalDoc(doc);
    setModalOpen(true);
    setModalLoading(true);
    try {
      const resp = await fetch(`/api/docs?docId=${doc.id}`);
      const data = (await resp.json()) as { doc?: Doc; chunks?: ChunkItem[]; error?: string };
      if (data.error) throw new Error(data.error);
      setModalChunks(data.chunks ?? []);
    } catch (err) {
      messageApi.error(err instanceof Error ? err.message : '获取切片失败');
    } finally {
      setModalLoading(false);
    }
  }

  // 计算 KPI
  const stats = useMemo(() => {
    const totalDocs = docs.length;
    const totalChunks = docs.reduce((acc, cur) => acc + (cur.totalChunks || 0), 0);
    const kbSet = new Set(docs.map((d) => d.knowledgeBase));
    return {
      totalDocs,
      totalChunks,
      kbCount: kbSet.size,
    };
  }, [docs]);

  // 过滤数据
  const filteredDocs = useMemo(() => {
    return docs.filter((d) => {
      const matchCat = selectedCategory === '全部' || d.knowledgeBase === selectedCategory;
      const matchSearch =
        d.title.toLowerCase().includes(searchText.toLowerCase()) ||
        d.source.toLowerCase().includes(searchText.toLowerCase());
      return matchCat && matchSearch;
    });
  }, [docs, selectedCategory, searchText]);

  const columns = [
    {
      title: '文档名称与来源',
      dataIndex: 'title',
      key: 'title',
      render: (t: string, r: Doc) => (
        <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
          <FileTextOutlined style={{ color: '#09090b', fontSize: 16 }} />
          <div>
            <div style={{ fontWeight: 600, color: '#09090b', fontSize: 13 }}>{t}</div>
            <div style={{ fontSize: 11, color: '#a1a1aa' }}>文件源: {r.source}</div>
          </div>
        </div>
      ),
    },
    {
      title: '所属知识库',
      dataIndex: 'knowledgeBase',
      key: 'knowledgeBase',
      width: 140,
      render: (kb: string) => (
        <span
          style={{
            fontSize: 12,
            padding: '2px 8px',
            borderRadius: 4,
            background: '#f4f4f5',
            color: '#09090b',
            border: '1px solid #e4e4e7',
          }}
        >
          {kb}
        </span>
      ),
    },
    {
      title: '切片数 (Chunks)',
      dataIndex: 'totalChunks',
      key: 'totalChunks',
      width: 130,
      render: (c: number) => (
        <span
          style={{
            fontSize: 12,
            fontWeight: 600,
            padding: '2px 8px',
            borderRadius: 4,
            background: '#fafafa',
            color: '#09090b',
            border: '1px solid #e4e4e7',
          }}
        >
          {c} 片段
        </span>
      ),
    },
    {
      title: '收录时间',
      dataIndex: 'createdAt',
      key: 'createdAt',
      width: 170,
      render: (t: string) => (
        <span style={{ fontSize: 12, color: '#71717a' }}>
          {new Date(t).toLocaleString()}
        </span>
      ),
    },
    {
      title: '操作',
      key: 'action',
      width: 140,
      render: (_: unknown, r: Doc) => (
        <Space size="small">
          <Tooltip title="查看切片内容与结构">
            <Button
              size="small"
              icon={<EyeOutlined />}
              onClick={() => handleViewChunks(r)}
              style={{ borderRadius: 4 }}
            >
              切片
            </Button>
          </Tooltip>
          <Popconfirm
            title="确认删除该文档？"
            description="删除后将级联清除切片与索引"
            onConfirm={() => handleDelete(r.id)}
            okText="删除"
            cancelText="取消"
          >
            <Button size="small" icon={<DeleteOutlined />} style={{ borderRadius: 4, color: '#71717a' }} />
          </Popconfirm>
        </Space>
      ),
    },
  ];

  return (
    <Layout style={{ minHeight: '100vh', backgroundColor: '#fafafa' }}>
      {contextHolder}
      <AppHeader activeKey="docs" />

      <Content style={{ padding: '24px 28px', maxWidth: 1140, margin: '0 auto', width: '100%' }}>
        {/* Page Title */}
        <div style={{ marginBottom: 20, display: 'flex', justifyContent: 'space-between', alignItems: 'flex-end' }}>
          <div>
            <h1 style={{ fontSize: 20, fontWeight: 700, color: '#09090b', marginBottom: 4 }}>
              知识库文档管理
            </h1>
            <p style={{ fontSize: 13, color: '#71717a' }}>
              上传并管理企业私有知识文档，自动进行文本解析、分块切片与向量索引。
            </p>
          </div>
          <Button icon={<ReloadOutlined />} onClick={loadDocs} loading={loading} style={{ borderRadius: 6 }}>
            刷新
          </Button>
        </div>

        {/* Top KPI Cards */}
        <Row gutter={[14, 14]} style={{ marginBottom: 20 }}>
          <Col xs={24} sm={12} md={6}>
            <Card style={{ borderRadius: 6, border: '1px solid #e4e4e7' }} styles={{ body: { padding: 14 } }}>
              <Statistic
                title={<span style={{ fontSize: 12, color: '#71717a' }}>已收录文档数</span>}
                value={stats.totalDocs}
                prefix={<FileTextOutlined style={{ color: '#09090b', marginRight: 6 }} />}
              />
            </Card>
          </Col>
          <Col xs={24} sm={12} md={6}>
            <Card style={{ borderRadius: 6, border: '1px solid #e4e4e7' }} styles={{ body: { padding: 14 } }}>
              <Statistic
                title={<span style={{ fontSize: 12, color: '#71717a' }}>切片总数 (Chunks)</span>}
                value={stats.totalChunks}
                prefix={<AppstoreOutlined style={{ color: '#09090b', marginRight: 6 }} />}
              />
            </Card>
          </Col>
          <Col xs={24} sm={12} md={6}>
            <Card style={{ borderRadius: 6, border: '1px solid #e4e4e7' }} styles={{ body: { padding: 14 } }}>
              <Statistic
                title={<span style={{ fontSize: 12, color: '#71717a' }}>知识库分类</span>}
                value={stats.kbCount}
                prefix={<DatabaseOutlined style={{ color: '#09090b', marginRight: 6 }} />}
              />
            </Card>
          </Col>
          <Col xs={24} sm={12} md={6}>
            <Card style={{ borderRadius: 6, border: '1px solid #e4e4e7' }} styles={{ body: { padding: 14 } }}>
              <div style={{ fontSize: 12, color: '#71717a', marginBottom: 2 }}>向量存储引擎</div>
              <div style={{ display: 'flex', alignItems: 'center', gap: 6, marginTop: 4 }}>
                <span style={{ fontSize: 14, fontWeight: 600, color: '#09090b' }}>SQLite + FTS5</span>
              </div>
            </Card>
          </Col>
        </Row>

        {/* Upload Card */}
        <Card
          title={<span style={{ fontSize: 14, fontWeight: 600, color: '#09090b' }}>导入文档</span>}
          style={{ marginBottom: 20, borderRadius: 6, border: '1px solid #e4e4e7' }}
          styles={{ body: { padding: 18 } }}
        >
          <Space orientation="vertical" style={{ width: '100%' }} size="middle">
            <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
              <span style={{ fontSize: 13, fontWeight: 500, color: '#27272a' }}>目标分类：</span>
              <Select
                value={knowledgeBase}
                onChange={setKnowledgeBase}
                style={{ width: 160 }}
                options={[
                  { value: '产品手册', label: '产品手册' },
                  { value: '员工制度', label: '员工制度' },
                  { value: '售后支持', label: '售后支持' },
                  { value: '默认知识库', label: '默认知识库' },
                ]}
              />
            </div>

            <Upload.Dragger
              accept=".pdf,.docx,.doc,.md,.txt"
              multiple={false}
              showUploadList={false}
              customRequest={async ({ file, onSuccess, onError }) => {
                const ok = await handleUpload(file as File);
                if (ok) onSuccess?.(null);
                else onError?.(new Error('upload failed'));
              }}
              disabled={uploading}
              style={{
                background: '#fafafa',
                border: '1px dashed #d4d4d8',
                borderRadius: 6,
                padding: '20px 0',
              }}
            >
              <p className="ant-upload-drag-icon" style={{ marginBottom: 8 }}>
                <InboxOutlined style={{ fontSize: 36, color: '#09090b' }} />
              </p>
              <p style={{ fontSize: 14, fontWeight: 600, color: '#09090b', marginBottom: 2 }}>
                {uploading ? '正在解析并切分...' : '点击或拖拽文件上传'}
              </p>
              <p style={{ fontSize: 12, color: '#71717a' }}>
                支持 PDF / Word / Markdown / 纯文本
              </p>
            </Upload.Dragger>
          </Space>
        </Card>

        {/* Document Table Section */}
        <Card
          title={
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
              <span style={{ fontSize: 14, fontWeight: 600, color: '#09090b' }}>
                已收录文档 ({filteredDocs.length})
              </span>
              <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                <Radio.Group
                  value={selectedCategory}
                  onChange={(e) => setSelectedCategory(e.target.value)}
                  size="small"
                  optionType="button"
                  buttonStyle="solid"
                >
                  {KB_CATEGORIES.map((cat) => (
                    <Radio.Button key={cat} value={cat}>
                      {cat}
                    </Radio.Button>
                  ))}
                </Radio.Group>

                <Input
                  prefix={<SearchOutlined style={{ color: '#a1a1aa' }} />}
                  placeholder="搜索文档..."
                  value={searchText}
                  onChange={(e) => setSearchText(e.target.value)}
                  size="small"
                  style={{ width: 160, borderRadius: 4, borderColor: '#e4e4e7' }}
                  allowClear
                />
              </div>
            </div>
          }
          style={{ borderRadius: 6, border: '1px solid #e4e4e7' }}
          styles={{ body: { padding: 0 } }}
        >
          <Table<Doc>
            rowKey="id"
            dataSource={filteredDocs}
            columns={columns}
            loading={loading}
            pagination={{ pageSize: 8 }}
            locale={{ emptyText: '暂无文档' }}
          />
        </Card>
      </Content>

      {/* 切片查看 Modal */}
      <Modal
        title={
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <AppstoreOutlined style={{ color: '#09090b' }} />
            <span>文档切片预览 — {modalDoc?.title}</span>
            <span
              style={{
                fontSize: 11,
                padding: '1px 6px',
                borderRadius: 4,
                background: '#f4f4f5',
                color: '#09090b',
                border: '1px solid #e4e4e7',
              }}
            >
              {modalChunks.length} Chunks
            </span>
          </div>
        }
        open={modalOpen}
        onCancel={() => setModalOpen(false)}
        footer={[
          <Button key="close" type="primary" onClick={() => setModalOpen(false)} style={{ background: '#09090b', borderRadius: 4 }}>
            关闭
          </Button>,
        ]}
        width={720}
      >
        <div style={{ maxHeight: 480, overflowY: 'auto', padding: '6px 2px' }}>
          {modalLoading ? (
            <div style={{ textAlign: 'center', padding: 30, color: '#a1a1aa' }}>加载切片数据中...</div>
          ) : (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
              {modalChunks.map((c, idx) => (
                <div
                  key={c.id || idx}
                  style={{
                    background: '#fafafa',
                    border: '1px solid #e4e4e7',
                    borderRadius: 6,
                    padding: '10px 12px',
                  }}
                >
                  <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: 6, alignItems: 'center' }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                      <span
                        style={{
                          fontSize: 11,
                          fontWeight: 600,
                          padding: '1px 5px',
                          borderRadius: 4,
                          background: '#f4f4f5',
                          color: '#09090b',
                          border: '1px solid #e4e4e7',
                        }}
                      >
                        #{c.chunkIndex + 1}
                      </span>
                      {c.sectionPath && c.sectionPath.length > 0 && (
                        <span style={{ fontSize: 12, color: '#52525b', display: 'flex', alignItems: 'center', gap: 4 }}>
                          <CompassOutlined /> {c.sectionPath.join(' > ')}
                        </span>
                      )}
                    </div>
                    {c.page != null && (
                      <span style={{ fontSize: 11, color: '#71717a' }}>第 {c.page} 页</span>
                    )}
                  </div>
                  <div
                    style={{
                      fontSize: 12,
                      lineHeight: 1.6,
                      color: '#27272a',
                      background: '#ffffff',
                      padding: 8,
                      borderRadius: 4,
                      border: '1px solid #e4e4e7',
                      whiteSpace: 'pre-wrap',
                    }}
                  >
                    {c.content}
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      </Modal>
    </Layout>
  );
}
