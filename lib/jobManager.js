'use strict';

const fs = require('fs');
const path = require('path');
const { randomUUID, createHash } = require('crypto');
const { executeCase } = require('./executor');
const { clone } = require('./schema');

const PLAN_FILE = /^plan-[\w-]+\.json$/;
const JOB_FILE = /^job-[\w-]+\.(json|ndjson)$/;
const DEFAULT_RETENTION_DAYS = 7;
const DEFAULT_MAX_JOBS = 200;

function summaryOf(results, planned) {
  const total = results.length;
  const pass = results.filter((r) => r.pass).length;
  return {
    planned,
    total,
    pass,
    fail: total - pass,
    notRun: Math.max(0, planned - total),
    passRate: total ? Math.round((pass / total) * 1000) / 10 : 0,
    avgLatency: total ? Math.round(results.reduce((n, r) => n + r.totalLatency, 0) / total) : 0,
    byCategory: results.reduce((a, r) => {
      a[r.category] ||= { total: 0, pass: 0 };
      a[r.category].total += 1;
      if (r.pass) a[r.category].pass += 1;
      return a;
    }, {}),
  };
}

function redact(value) {
  if (Array.isArray(value)) return value.map(redact);
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, /authorization|api[-_]?key|password|secret|^token$/i.test(k) ? '***' : redact(v)]));
  return value;
}

class JobManager {
  constructor(directory, executor = executeCase, options = {}) {
    this.directory = directory;
    this.executor = executor;
    this.retentionDays = options.retentionDays ?? (Number(process.env.JOB_RETENTION_DAYS) || DEFAULT_RETENTION_DAYS);
    this.maxJobs = options.maxJobs ?? DEFAULT_MAX_JOBS;
    this.plans = new Map();
    this.jobs = new Map();
    this.active = new Map();
    fs.mkdirSync(directory, { recursive: true });
    this.load();
    this.cleanup();
  }

  /* ------------------------------ 持久化 ------------------------------ */

  load() {
    for (const file of fs.readdirSync(this.directory).filter((f) => PLAN_FILE.test(f) || JOB_FILE.test(f))) {
      const full = path.join(this.directory, file);
      if (file.endsWith('.ndjson')) continue;
      let data;
      try {
        data = JSON.parse(fs.readFileSync(full, 'utf8'));
      } catch {
        // 半个文件（写入中途退出）不应该让服务起不来
        continue;
      }
      if (file.startsWith('plan-')) {
        this.plans.set(data.id, data);
        continue;
      }
      if (['running', 'stopping'].includes(data.status)) {
        data.status = 'interrupted';
        data.finishedAt = new Date().toISOString();
        this.saveMeta(data);
      }
      const stream = path.join(this.directory, `job-${data.id}.ndjson`);
      if (fs.existsSync(stream)) {
        // 结果走追加文件，避免每完成一条就把整个任务重写一遍。
        data.results = fs
          .readFileSync(stream, 'utf8')
          .split('\n')
          .filter(Boolean)
          .flatMap((line) => {
            try { return [JSON.parse(line)]; } catch { return []; }
          });
      }
      if (!Array.isArray(data.results)) data.results = [];
      this.jobs.set(data.id, data);
    }
  }

  saveMeta(data) {
    const { results, ...meta } = data;
    const destination = path.join(this.directory, `job-${data.id}.json`);
    const temporary = `${destination}.tmp`;
    fs.writeFileSync(temporary, JSON.stringify({ ...meta, resultCount: results ? results.length : meta.resultCount || 0 }, null, 2), 'utf8');
    fs.renameSync(temporary, destination);
  }

  appendResult(job, result) {
    fs.appendFileSync(path.join(this.directory, `job-${job.id}.ndjson`), `${JSON.stringify(result)}\n`, 'utf8');
  }

  save(kind, data) {
    const destination = path.join(this.directory, `${kind}-${data.id}.json`);
    const temporary = `${destination}.tmp`;
    fs.writeFileSync(temporary, JSON.stringify(data, null, 2), 'utf8');
    fs.renameSync(temporary, destination);
  }

  /** 只清理本服务自己写入的 plan/job 文件，其余文件一律不碰。 */
  cleanup() {
    const cutoff = Date.now() - this.retentionDays * 86400000;
    let removed = 0;
    for (const file of fs.readdirSync(this.directory)) {
      if (!PLAN_FILE.test(file) && !JOB_FILE.test(file)) continue;
      const full = path.join(this.directory, file);
      try {
        if (fs.statSync(full).mtimeMs < cutoff) {
          fs.unlinkSync(full);
          removed += 1;
        }
      } catch { /* 并发删除，忽略 */ }
    }
    // 数量上限：只保留最近的若干次任务
    const jobs = [...this.jobs.values()].sort((a, b) => String(b.startedAt).localeCompare(String(a.startedAt)));
    for (const job of jobs.slice(this.maxJobs)) {
      this.jobs.delete(job.id);
      for (const suffix of ['json', 'ndjson']) {
        try { fs.unlinkSync(path.join(this.directory, `job-${job.id}.${suffix}`)); removed += 1; } catch { /* 已删除 */ }
      }
    }
    return removed;
  }

  /* ------------------------------ 用例快照 ----------------------------- */

  approve(payload) {
    if (payload.confirmed !== true) throw new Error('请先确认测试用例和执行目标');
    const target = new URL(payload.baseUrl);
    if (!['http:', 'https:'].includes(target.protocol) || target.username || target.password || target.search || target.hash) {
      throw new Error('Base URL 应为 HTTP / HTTPS 地址，不能包含凭证、查询参数或片段');
    }
    if (!Array.isArray(payload.cases) || !payload.cases.length || payload.cases.length > 3000) throw new Error('请选择 1 至 3000 条用例');
    const ids = new Set();
    for (const c of payload.cases) {
      if (!c.id || ids.has(c.id)) throw new Error('用例编号缺失或重复');
      ids.add(c.id);
      const steps = c.steps?.length ? c.steps : [c];
      if (steps.length > 50) throw new Error('单条用例最多 50 个步骤');
      for (const step of steps) {
        if (!step.request || !/^(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)$/.test(step.request.method) || typeof step.request.path !== 'string' || !step.request.path.startsWith('/') || step.request.path.startsWith('//')) {
          throw new Error(`${c.id} 请求格式无效`);
        }
        const e = step.expect;
        const okStatus = e && (Number.isInteger(e.status) || (Array.isArray(e.statuses) && e.statuses.length && e.statuses.every((s) => Number.isInteger(s) && s >= 100 && s <= 599)) || ['2xx', '4xx'].includes(e.statusRange));
        if (!okStatus) throw new Error(`${c.id} 缺少合法状态码断言`);
      }
    }
    const snapshot = clone({
      specTitle: payload.specTitle || '',
      specVersion: payload.specVersion || '',
      baseUrl: target.toString().replace(/\/$/, ''),
      cases: payload.cases,
      coverage: payload.coverage || {},
      warnings: payload.warnings || [],
    });
    const plan = { id: randomUUID(), approvedAt: new Date().toISOString(), digest: createHash('sha256').update(JSON.stringify(snapshot)).digest('hex'), ...snapshot };
    this.save('plan', plan);
    this.plans.set(plan.id, plan);
    return { id: plan.id, digest: plan.digest, approvedAt: plan.approvedAt, count: plan.cases.length, baseUrl: plan.baseUrl };
  }

  /* ------------------------------- 执行 ------------------------------- */

  start(planId, { token = '', credentials = {}, timeoutMs = 15000 } = {}) {
    const plan = this.plans.get(planId);
    if (!plan) throw new Error('找不到已确认的用例快照');
    if (this.active.size >= 3) throw new Error('已有 3 个任务执行中，请等待或停止任务');
    const job = {
      id: randomUUID(),
      planId,
      planDigest: plan.digest,
      specTitle: plan.specTitle,
      baseUrl: plan.baseUrl,
      approvedAt: plan.approvedAt,
      startedAt: new Date().toISOString(),
      status: 'running',
      planned: plan.cases.length,
      results: [],
    };
    this.saveMeta(job);
    this.jobs.set(job.id, job);
    const controller = new AbortController();
    this.active.set(job.id, controller);

    const run = async () => {
      let cursor = 0;
      const worker = async () => {
        while (!controller.signal.aborted && cursor < plan.cases.length) {
          const c = plan.cases[cursor++];
          let result;
          try {
            result = await this.executor({ baseUrl: plan.baseUrl, token, credentials, timeoutMs, testCase: c, signal: controller.signal });
          } catch (e) {
            result = { caseId: c.id, title: c.title, category: c.category, endpointKey: c.endpointKey, pass: false, error: e.message, hint: e.message, totalLatency: 0, steps: [] };
          }
          job.results.push(result);
          this.appendResult(job, result);
        }
      };
      const progress = setInterval(() => this.saveMeta(job), 2000);
      try {
        await Promise.all([worker(), worker(), worker()]);
        job.status = controller.signal.aborted ? 'cancelled' : 'completed';
      } catch (e) {
        controller.abort();
        job.status = 'failed';
        job.error = e.message;
      } finally {
        clearInterval(progress);
        job.finishedAt = new Date().toISOString();
        this.active.delete(job.id);
        this.saveMeta(job);
      }
    };

    run().catch((e) => {
      job.error = e.message;
      job.status = 'failed';
      this.active.delete(job.id);
      this.saveMeta(job);
    });
    return this.get(job.id);
  }

  /**
   * @param {number} from 只返回该下标之后的结果，轮询时避免重复传输整份结果。
   */
  get(id, from = 0) {
    const job = this.jobs.get(id);
    if (!job) return null;
    const results = from > 0 ? job.results.slice(from) : job.results;
    return { ...clone({ ...job, results }), resultCount: job.results.length, summary: summaryOf(job.results, job.planned) };
  }

  list() {
    return [...this.jobs.values()]
      .sort((a, b) => String(b.startedAt).localeCompare(String(a.startedAt)))
      .slice(0, 50)
      .map((j) => ({ id: j.id, specTitle: j.specTitle, baseUrl: j.baseUrl, startedAt: j.startedAt, status: j.status, summary: summaryOf(j.results, j.planned) }));
  }

  stop(id) {
    const controller = this.active.get(id);
    if (controller) {
      this.jobs.get(id).status = 'stopping';
      controller.abort();
      this.saveMeta(this.jobs.get(id));
    }
    return this.get(id);
  }

  /**
   * 回读已确认的用例快照，用于审计「当时到底确认了什么」。
   * 内存里没有时回落到磁盘，避免服务重启后取不到历史快照。
   */
  getPlan(id) {
    const cached = this.plans.get(id);
    if (cached) return clone(cached);
    const file = path.join(this.directory, `plan-${id}.json`);
    try {
      const plan = JSON.parse(fs.readFileSync(file, 'utf8'));
      this.plans.set(plan.id, plan);
      return clone(plan);
    } catch {
      return null;
    }
  }

  report(id) {
    const job = this.get(id);
    if (!job) return null;
    const plan = this.plans.get(job.planId);
    return redact({
      generatedAt: new Date().toISOString(),
      ...job,
      confirmation: plan ? { approvedAt: plan.approvedAt, digest: plan.digest } : null,
      cases: plan ? plan.cases : [],
      coverage: plan ? plan.coverage : {},
      warnings: plan ? plan.warnings : [],
    });
  }
}

module.exports = { JobManager, summaryOf };
