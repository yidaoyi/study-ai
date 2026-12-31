/**
 * 定时学习+运动提醒 Netlify Function（医学陪伴版）
 * 每天选一位医学角色，用智谱生成该角色风格的提醒，推企业微信群。
 * 读取：①学习数据（本 store，由 study.js 写入）②运动数据（跨站读 onepiece 的 /stats）
 * 让提醒既问学习进度，也顺带关心运动。
 * 环境变量：ZHIPU_API_KEY、WECOM_WEBHOOK_URL
 */

const { getStore, connectLambda } = require('@netlify/blobs');
const { CREW, buildSystem, pickPersona } = require('./crew-data');

const ZHIPU_API_URL = 'https://open.bigmodel.cn/api/paas/v4/chat/completions';
const MODEL = 'glm-4-flash';

const STUDY_STORE = 'study-data';
/* ⚠️ v1.7.0 修复隐藏 bug：这里原来写死 'main'，但主人的数据按身份码存在 'u:maidong' 分片
 * （见 study.js / chat.js 的 KEY 规则）。也就是说：上线以来每日提醒一直在读一个空抽屉，
 * summarizeStudy 永远拿到 null，推送永远是"新手问候"。改成主人的真实分片。 */
const STUDY_KEY = 'u:maidong';
const ONEMIECE_STATS_URL = 'https://onepieceai.netlify.app/.netlify/functions/stats';

/* 题库静态文件（3MB），require 一次会被 esbuild 打进函数包，进程内常驻 —— 每天 2 次调用无所谓 */
let QUESTIONS = null;
function loadQuestions() {
  if (QUESTIONS) return QUESTIONS;
  try {
    QUESTIONS = require('../../data/questions/questions.json');
  } catch (err) {
    console.error('题库加载失败：', err.message);
    QUESTIONS = null;
  }
  return QUESTIONS;
}

/* 挑一道推送用题：优先「最近答错的题」（错题重练是最强的回来理由）；
 * 还没刷过题时，按日期从没做过的题里轮换一道 —— 保证推送永远带一道真题。 */
function pickPushQuestion(d) {
  const qs = loadQuestions();
  if (!qs || !qs.questions || !qs.questions.length) return null;
  const rec = (d && d.quiz) || {};
  const wrongKeys = Object.keys(rec)
    .filter((k) => rec[k] && rec[k].ok === false)
    .sort((a, b) => (rec[b].t || 0) - (rec[a].t || 0));
  if (wrongKeys.length) {
    const q = qs.questions.find((x) => String(x.i) === String(wrongKeys[0]));
    if (q) return { q, kind: 'wrong', picked: rec[wrongKeys[0]].a };
  }
  const doneSet = new Set(Object.keys(rec));
  const undone = qs.questions.filter((x) => !doneSet.has(String(x.i)));
  const pool = undone.length ? undone : qs.questions;
  const day = Math.floor(Date.now() / 86400000);
  const q = pool[day % pool.length];
  return q ? { q, kind: undone.length ? 'fresh' : 'again', picked: null } : null;
}

function questionMarkdown(item) {
  const letters = ['A', 'B', 'C', 'D', 'E'];
  const lines = [];
  lines.push('**' + String(item.q || '').slice(0, 180) + '**');
  (item.o || []).forEach((t, i) => {
    const mark = item.a === letters[i] ? ' ✅' : '';
    lines.push('> ' + letters[i] + '. ' + String(t).slice(0, 80) + mark);
  });
  if (item.r) lines.push('');
  lines.push(item.r ? '📖 解析：' + String(item.r).slice(0, 240) : '📖 题库没给这条的解析，打开站点看完整题面。');
  return lines.join('\n');
}

function getBeijingHour(date = new Date()) {
  return new Date(date.getTime() + 8 * 3600 * 1000).getUTCHours();
}

function resolveSlot(event) {
  const slot = event.queryStringParameters?.slot;
  if (slot === 'morning' || slot === 'afternoon') return slot;
  return getBeijingHour() < 12 ? 'morning' : 'afternoon';
}

// 9 位船员 -> 6 位医学角色，按日期轮换（早晚各一位）
function pickCrew(date = new Date(), slotIndex = 0) {
  const dayKey = Math.floor(date.getTime() / 86400000);
  const idx = (dayKey * 2 + slotIndex) % CREW.length;
  return CREW[idx];
}

async function getStudyStats() {
  try {
    const store = getStore(STUDY_STORE);
    const d = await store.get(STUDY_KEY, { type: 'json' });
    return d || null;
  } catch (err) {
    console.error('读取学习数据失败：', err.message);
    return null;
  }
}

async function getExerciseStats() {
  try {
    const r = await fetch(ONEMIECE_STATS_URL);
    if (r.ok) return await r.json();
    return null;
  } catch (err) {
    console.error('读取运动数据失败：', err.message);
    return null;
  }
}

function summarizeStudy(d) {
  if (!d) return '暂时还没有学习记录（把麦冬当成刚开始备考的新手）';
  const checked = d.checkedItems || {};
  const done = Object.keys(checked).filter((k) => checked[k]).length;
  const total = d.meta?.totalItems || 1025;
  const pct = ((done / total) * 100).toFixed(1);
  const last = d.checkins?.length ? d.checkins[d.checkins.length - 1] : null;
  const parts = [];
  parts.push(`大纲已掌握 ${done}/${total} 个细目（约 ${pct}%）`);
  if (last) parts.push(`最近打卡：${last}`);
  else parts.push('还没有打卡记录');
  if (d.examDate) parts.push(`目标考试日期：${d.examDate}`);
  return parts.join('；');
}

function summarizeExercise(j) {
  const s = j?.stats;
  if (!s) return '运动数据暂时读不到（可顺带问一句今天动了吗）';
  const parts = [];
  parts.push(`近7天锻炼 ${s.weeklyCount ?? '?'} 次，连续 ${s.streakDays ?? '?'} 天`);
  if (s.lastWorkout) parts.push(`最近一次：${s.lastWorkout.date} ${s.lastWorkout.type} ${s.lastWorkout.count || ''}`);
  return parts.join('；');
}

async function generateReminder(crew, personaText, slot, studyLine, exerciseLine) {
  const apiKey = process.env.ZHIPU_API_KEY;
  if (!apiKey) throw new Error('缺少环境变量 ZHIPU_API_KEY');
  const slotLabel = slot === 'morning' ? '早上7点' : '下午1点';
  const prompt = [
    crew.user,
    `现在是${slotLabel}（北京时间）。`,
    `麦冬最近的学习情况：${studyLine}。`,
    `她的运动情况：${exerciseLine}。`,
    '请像朋友一样自然地提到这些真实情况（夸夸坚持、温柔督促、结合学习进度开个玩笑都可以），自然地兼顾学习和运动，不要罗列数据、不要超出角色人设、不要使用markdown格式。',
  ].join('\n');

  const resp = await fetch(ZHIPU_API_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
    body: JSON.stringify({
      model: MODEL,
      messages: [
        { role: 'system', content: buildSystem(crew, personaText) },
        { role: 'user', content: prompt },
      ],
      temperature: 0.9,
      max_tokens: 150,
    }),
  });
  if (!resp.ok) throw new Error(`智谱 API 返回 ${resp.status}`);
  const data = await resp.json();
  const text = (data?.choices?.[0]?.message?.content || '').trim();
  if (!text) throw new Error('智谱 API 返回空内容');
  return text.slice(0, 200);
}

async function sendToWeCom(title, content, siteUrl) {
  const webhookUrl = process.env.WECOM_WEBHOOK_URL;
  if (!webhookUrl) throw new Error('缺少环境变量 WECOM_WEBHOOK_URL');
  const mdContent = `## ${title}\n${content}\n[📋 打开学习陪伴台](${siteUrl})`;
  const resp = await fetch(webhookUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ msgtype: 'markdown', markdown: { content: mdContent } }),
  });
  if (!resp.ok) throw new Error(`企业微信 返回 ${resp.status}`);
  return resp.json();
}

/* 角色提醒的安全包装：AI 挂了就用 fallback 兜底，绝不阻断推送 */
async function safeReminder(crew, personaText, slot, studyLine, exerciseLine) {
  try {
    const reminder = await generateReminder(crew, personaText, slot, studyLine, exerciseLine);
    return { reminder: reminder, aiUsed: true };
  } catch (err) {
    return { reminder: crew.fallback || '该温书啦！今天也动一动～', aiUsed: false };
  }
}

/* AI 开场白（morning 错题推送用）：一句角色口吻的话领出下面这道题。
 * 失败不阻断 —— 推送主体是题目本身，AI 只是添头。 */async function generateOpener(crew, personaText, studyLine) {
  try {
    const apiKey = process.env.ZHIPU_API_KEY;
    if (!apiKey) throw new Error('no key');
    const resp = await fetch(ZHIPU_API_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
      body: JSON.stringify({
        model: MODEL,
        messages: [
          { role: 'system', content: buildSystem(crew, personaText) },
          {
            role: 'user',
            content: `麦冬的进度：${studyLine}。\n现在早上7点。请用你角色的一两句话（30字以内）叫她来做今天这道题，只输出这一句话，不要markdown，不要罗列数据。`,
          },
        ],
        temperature: 0.9,
        max_tokens: 60,
      }),
    });
    if (!resp.ok) throw new Error('zhipu ' + resp.status);
    const j = await resp.json();
    const text = (j?.choices?.[0]?.message?.content || '').trim();
    return text ? text.slice(0, 80) : null;
  } catch (err) {
    return null;
  }
}

exports.handler = async (event) => {
  connectLambda(event);
  if (event.httpMethod !== 'GET' && event.httpMethod !== 'POST') {
    return { statusCode: 405, body: JSON.stringify({ error: 'Method Not Allowed' }) };
  }

  const date = new Date();
  const slot = resolveSlot(event);
  const slotIndex = slot === 'morning' ? 0 : 1;
  const crew = pickCrew(date, slotIndex);
  const studyData = await getStudyStats();
  const studyLine = summarizeStudy(studyData);
  const exerciseLine = summarizeExercise(await getExerciseStats());
  // 主人给这个角色写了私设的话，每日提醒也照私设的口吻来（底层规则仍由 buildSystem 保留）
  const p = pickPersona(studyData, crew.name);
  const personaText = p.on ? p.text : '';

  const siteUrl = process.env.URL || process.env.SITE_URL || 'https://studyai.netlify.app';
  let title;
  let body;
  let aiUsed = false;

  if (slot === 'morning') {
    /* ===== 早上 7 点：昨日错题 / 今日一题 —— 推送本身就是学习内容 ===== */
    const item = pickPushQuestion(studyData);
    const opener = await generateOpener(crew, personaText, studyLine);
    aiUsed = !!opener;

    if (item) {
      const head = item.kind === 'wrong'
        ? `你上次这道题选了 ${item.picked || '？'}，答错了。热乎的，趁早重做：`
        : item.kind === 'fresh'
          ? '今天这道你还没做过，先试试：'
          : '题都过了一遍的话，就从头再轮一轮，这道再来一次：';
      title = `${crew.emoji} ${crew.name}·今日一题`;
      body = [
        opener || '来都来了，刷一题是一题。',
        '',
        head,
        '',
        questionMarkdown(item.q),
        '',
        `[✏️ 打开重做](${siteUrl}/index.html#quiz)`,
      ].join('\n');
    } else {
      const r = await safeReminder(crew, personaText, slot, studyLine, exerciseLine);
      title = `${crew.emoji} ${crew.name}喊你学习啦`;
      body = r.reminder + `\n[📋 打开学习陪伴台](${siteUrl})`;
      aiUsed = r.aiUsed;
    }
  } else {
    /* ===== 下午 1 点：进度 + 角色问候（数据修复后 studyLine 是真实的了） ===== */
    const r = await safeReminder(crew, personaText, slot, studyLine, exerciseLine);
    title = `${crew.emoji} ${crew.name}喊你学习啦`;
    body = r.reminder + `\n[📋 打开学习陪伴台](${siteUrl})`;
    aiUsed = r.aiUsed;
  }

  try {
    const result = await sendToWeCom(title, body, siteUrl);
    return {
      statusCode: 200,
      body: JSON.stringify({ ok: true, date: date.toISOString(), slot, crew: crew.name, emoji: crew.emoji, title, reminder: body, aiUsed, studyLine, exerciseLine, siteUrl, wecom: result }),
    };
  } catch (err) {
    return {
      statusCode: 502,
      body: JSON.stringify({ ok: false, error: err.message, slot, title, reminder: body, siteUrl }),
    };
  }
};
