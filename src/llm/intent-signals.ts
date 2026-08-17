/**
 * 入口路由共用的确定性信号。
 *
 * 这些规则只负责保守覆盖模型判断，不直接生成答案。
 */

const KNOWLEDGE_SIGNAL = /公司|本公司|内部|知识库|考勤|制度|报销|年假|公积金|手册|售后|保修|故障|请假|差旅|员工|流程|规定|产品|设备|型号|系统/;
const REALTIME_SIGNAL = /天气|气温|新闻|股价|汇率|实时|温度|降雨|台风/;

export function hasStrongKnowledgeSignal(text: string): boolean {
  return KNOWLEDGE_SIGNAL.test(text);
}

export function hasRealtimeSignal(text: string): boolean {
  return REALTIME_SIGNAL.test(text);
}

/** Web 入口的实时快速判断，保留“今天几度”这类自然表达。 */
export function isRealtimeQuestion(text: string): boolean {
  return hasRealtimeSignal(text) || /今天.*度/.test(text);
}
