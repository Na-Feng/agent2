'use client';

import React, { useEffect, useRef, useState } from 'react';
import { Card, Col, Layout, Row, Statistic, message, Button, Tooltip } from 'antd';
import {
  RobotOutlined,
  ReloadOutlined,
  ClockCircleOutlined,
  LineChartOutlined,
  PieChartOutlined,
  InfoCircleOutlined,
  LikeOutlined,
} from '@ant-design/icons';
import { AppHeader } from '../../components/AppHeader';
import * as echarts from 'echarts';

const { Content } = Layout;

interface Metrics {
  total_queries: number;
  interacted: number;
  ctr_at_10: number;
  mrr_approx: number;
  feedback_up_rate: number;
  up_count: number;
  down_count: number;
  no_click_rate: number;
  avg_took_ms: number;
  verdict_distribution: Record<string, number>;
  unsupported_rate: number;
}

interface TrendPoint {
  day: string;
  queries: number;
  ctr: number;
  avgTookMs: number;
}

function useEChart(option: echarts.EChartsOption | null) {
  const ref = useRef<HTMLDivElement>(null);
  const chartInstance = useRef<echarts.ECharts | null>(null);

  useEffect(() => {
    if (!ref.current || !option) return;
    if (!chartInstance.current) {
      chartInstance.current = echarts.init(ref.current);
    }
    chartInstance.current.setOption(option, true);

    const onResize = () => chartInstance.current?.resize();
    window.addEventListener('resize', onResize);
    return () => {
      window.removeEventListener('resize', onResize);
    };
  }, [option]);

  useEffect(() => {
    return () => {
      chartInstance.current?.dispose();
      chartInstance.current = null;
    };
  }, []);

  return ref;
}

export default function DashboardPage() {
  const [metrics, setMetrics] = useState<Metrics | null>(null);
  const [trend, setTrend] = useState<TrendPoint[]>([]);
  const [loading, setLoading] = useState(false);
  const [messageApi, contextHolder] = message.useMessage();

  const loadMetrics = async () => {
    setLoading(true);
    try {
      const resp = await fetch('/api/metrics');
      const data = await resp.json();
      if (data.error) throw new Error(data.error);
      setMetrics(data.metrics);
      setTrend(data.trend ?? []);
    } catch (err) {
      messageApi.error(err instanceof Error ? err.message : '加载指标失败');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    loadMetrics();
  }, []);

  // 1. 证据支持分布饼图（黑白灰单色系）
  const verdictOption: echarts.EChartsOption | null = metrics
    ? {
        tooltip: {
          trigger: 'item',
          formatter: '{b}: <b>{c}</b> ({d}%)',
          backgroundColor: '#09090b',
          borderColor: '#27272a',
          textStyle: { color: '#ffffff', fontSize: 12 },
        },
        legend: {
          bottom: '5%',
          left: 'center',
          icon: 'circle',
          textStyle: { color: '#52525b', fontSize: 12 },
        },
        series: [
          {
            name: '证据验证状态',
            type: 'pie',
            radius: ['45%', '70%'],
            center: ['50%', '45%'],
            avoidLabelOverlap: false,
            itemStyle: {
              borderRadius: 4,
              borderColor: '#ffffff',
              borderWidth: 2,
            },
            label: {
              show: false,
              position: 'center',
            },
            emphasis: {
              label: {
                show: true,
                fontSize: 13,
                fontWeight: 'bold',
                formatter: '{b}\n{d}%',
                color: '#09090b',
              },
            },
            data: [
              {
                name: '证据支持',
                value: metrics.verdict_distribution['supported'] ?? 0,
                itemStyle: { color: '#09090b' },
              },
              {
                name: '部分支持',
                value: metrics.verdict_distribution['partial'] ?? 0,
                itemStyle: { color: '#71717a' },
              },
              {
                name: '证据不足',
                value: metrics.verdict_distribution['unsupported'] ?? 0,
                itemStyle: { color: '#d4d4d8' },
              },
            ],
          },
        ],
      }
    : null;

  // 2. 趋势柱状 + 折线图（黑白灰单色系）
  const trendOption: echarts.EChartsOption | null = trend.length
    ? {
        tooltip: {
          trigger: 'axis',
          backgroundColor: '#09090b',
          borderColor: '#27272a',
          textStyle: { color: '#ffffff', fontSize: 12 },
        },
        legend: {
          data: ['查询次数', 'CTR@10 (%)', '平均耗时 (s)'],
          top: 0,
          textStyle: { color: '#52525b', fontSize: 12 },
        },
        grid: {
          left: '3%',
          right: '4%',
          bottom: '3%',
          top: '18%',
          containLabel: true,
        },
        xAxis: {
          type: 'category',
          data: trend.map((t) => t.day),
          axisLine: { lineStyle: { color: '#e4e4e7' } },
          axisLabel: { color: '#71717a' },
        },
        yAxis: [
          {
            type: 'value',
            name: '查询次数',
            axisLabel: { color: '#71717a' },
            splitLine: { lineStyle: { color: '#f4f4f5' } },
          },
          {
            type: 'value',
            name: 'CTR(%) / 耗时(s)',
            min: 0,
            max: 100,
            axisLabel: { color: '#71717a', formatter: '{value}%' },
            splitLine: { show: false },
          },
          {
            type: 'value',
            name: '耗时(s)',
            min: 0,
            axisLabel: { color: '#a1a1aa', formatter: '{value}s' },
            splitLine: { show: false },
          },
        ],
        series: [
          {
            name: '查询次数',
            type: 'bar',
            barMaxWidth: 24,
            itemStyle: {
              color: '#09090b',
              borderRadius: [3, 3, 0, 0],
            },
            data: trend.map((t) => t.queries),
          },
          {
            name: 'CTR@10 (%)',
            type: 'line',
            yAxisIndex: 1,
            smooth: true,
            itemStyle: { color: '#52525b' },
            lineStyle: { width: 2 },
            data: trend.map((t) => Math.round(t.ctr * 100)),
          },
          {
            name: '平均耗时 (s)',
            type: 'line',
            yAxisIndex: 2,
            smooth: true,
            itemStyle: { color: '#a1a1aa' },
            lineStyle: { width: 2, type: 'dashed' },
            data: trend.map((t) => +(t.avgTookMs / 1000).toFixed(1)),
          },
        ],
      }
    : null;

  const verdictRef = useEChart(verdictOption);
  const trendRef = useEChart(trendOption);

  return (
    <Layout style={{ minHeight: '100vh', backgroundColor: '#fafafa' }}>
      {contextHolder}
      <AppHeader activeKey="dashboard" />

      <Content style={{ padding: '24px 28px', maxWidth: 1140, margin: '0 auto', width: '100%' }}>
        {/* Title Header */}
        <div style={{ marginBottom: 20, display: 'flex', justifyContent: 'space-between', alignItems: 'flex-end' }}>
          <div>
            <h1 style={{ fontSize: 20, fontWeight: 700, color: '#09090b', marginBottom: 4 }}>
              RAG 效果监控看板
            </h1>
            <p style={{ fontSize: 13, color: '#71717a' }}>
              追踪问答检索命中率 (CTR@10)、排序质量 (MRR)、响应延迟及证据支持度分布。
            </p>
          </div>
          <Button icon={<ReloadOutlined />} onClick={loadMetrics} loading={loading} style={{ borderRadius: 6 }}>
            刷新
          </Button>
        </div>

        {/* 6 大核心指标卡片 */}
        <Row gutter={[14, 14]} style={{ marginBottom: 20 }}>
          <Col xs={24} sm={12} md={4}>
            <Card style={{ borderRadius: 6, border: '1px solid #e4e4e7' }} styles={{ body: { padding: 14 } }}>
              <Statistic
                title={<span style={{ fontSize: 12, color: '#71717a' }}>查询总数</span>}
                value={metrics?.total_queries ?? 0}
                styles={{ content: { color: '#09090b', fontWeight: 600 } }}
                prefix={<RobotOutlined style={{ color: '#09090b', marginRight: 4 }} />}
              />
            </Card>
          </Col>
          <Col xs={24} sm={12} md={4}>
            <Card style={{ borderRadius: 6, border: '1px solid #e4e4e7' }} styles={{ body: { padding: 14 } }}>
              <Statistic
                title={
                  <Tooltip title="Top 10 检索结果中被引用的比例">
                    <span style={{ fontSize: 12, color: '#71717a', cursor: 'help' }}>
                      CTR@10 <InfoCircleOutlined style={{ fontSize: 11 }} />
                    </span>
                  </Tooltip>
                }
                value={metrics ? Math.round(metrics.ctr_at_10 * 100) : 0}
                suffix="%"
                styles={{ content: { color: '#09090b', fontWeight: 600 } }}
              />
            </Card>
          </Col>
          <Col xs={24} sm={12} md={4}>
            <Card style={{ borderRadius: 6, border: '1px solid #e4e4e7' }} styles={{ body: { padding: 14 } }}>
              <Statistic
                title={
                  <Tooltip title="首个相关片段排名的倒数均值">
                    <span style={{ fontSize: 12, color: '#71717a', cursor: 'help' }}>
                      MRR 近似 <InfoCircleOutlined style={{ fontSize: 11 }} />
                    </span>
                  </Tooltip>
                }
                value={metrics?.mrr_approx ?? 0}
                precision={2}
                styles={{ content: { color: '#09090b', fontWeight: 600 } }}
              />
            </Card>
          </Col>
          <Col xs={24} sm={12} md={4}>
            <Card style={{ borderRadius: 6, border: '1px solid #e4e4e7' }} styles={{ body: { padding: 14 } }}>
              <Statistic
                title={<span style={{ fontSize: 12, color: '#71717a' }}>用户点赞率</span>}
                value={metrics ? Math.round(metrics.feedback_up_rate * 100) : 0}
                suffix="%"
                styles={{ content: { color: '#09090b', fontWeight: 600 } }}
                prefix={<LikeOutlined style={{ color: '#09090b', marginRight: 4 }} />}
              />
            </Card>
          </Col>
          <Col xs={24} sm={12} md={4}>
            <Card style={{ borderRadius: 6, border: '1px solid #e4e4e7' }} styles={{ body: { padding: 14 } }}>
              <Statistic
                title={<span style={{ fontSize: 12, color: '#71717a' }}>平均耗时</span>}
                value={
                  metrics
                    ? metrics.avg_took_ms >= 1000
                      ? +(metrics.avg_took_ms / 1000).toFixed(1)
                      : Math.round(metrics.avg_took_ms)
                    : 0
                }
                suffix={metrics && metrics.avg_took_ms >= 1000 ? 's' : 'ms'}
                groupSeparator=""
                precision={metrics && metrics.avg_took_ms >= 1000 ? 1 : 0}
                styles={{ content: { color: '#09090b', fontWeight: 600 } }}
                prefix={<ClockCircleOutlined style={{ color: '#09090b', marginRight: 4 }} />}
              />
            </Card>
          </Col>
          <Col xs={24} sm={12} md={4}>
            <Card style={{ borderRadius: 6, border: '1px solid #e4e4e7' }} styles={{ body: { padding: 14 } }}>
              <Statistic
                title={
                  <Tooltip title="检索证据不足以充分支撑回答的比例">
                    <span style={{ fontSize: 12, color: '#71717a', cursor: 'help' }}>
                      证据不足率 <InfoCircleOutlined style={{ fontSize: 11 }} />
                    </span>
                  </Tooltip>
                }
                value={metrics ? Math.round(metrics.unsupported_rate * 100) : 0}
                suffix="%"
                styles={{ content: { color: '#09090b', fontWeight: 600 } }}
              />
            </Card>
          </Col>
        </Row>

        {/* ECharts 图表展示区 */}
        <Row gutter={[14, 14]}>
          <Col xs={24} lg={9}>
            <Card
              title={
                <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                  <PieChartOutlined style={{ color: '#09090b' }} />
                  <span style={{ fontSize: 14, fontWeight: 600, color: '#09090b' }}>证据支持度分布</span>
                </div>
              }
              style={{ borderRadius: 6, border: '1px solid #e4e4e7', height: 380 }}
            >
              <div ref={verdictRef} style={{ height: 300, width: '100%' }} />
            </Card>
          </Col>

          <Col xs={24} lg={15}>
            <Card
              title={
                <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                  <LineChartOutlined style={{ color: '#09090b' }} />
                  <span style={{ fontSize: 14, fontWeight: 600, color: '#09090b' }}>查询量与性能趋势 (近 7 日)</span>
                </div>
              }
              style={{ borderRadius: 6, border: '1px solid #e4e4e7', height: 380 }}
            >
              <div ref={trendRef} style={{ height: 300, width: '100%' }} />
            </Card>
          </Col>
        </Row>
      </Content>
    </Layout>
  );
}
