const PLAN_FIELDS = new Set(['subject', 'preserves', 'variants']);
const MAX_INSTRUCTIONS = 5;
const fail = (code) => { const error = new Error(code); error.code = code; return error; };
const text = (value, max = 200) => typeof value === 'string' && value.trim().length > 0 && value.length <= max;
const textList = (value, max = 20) => Array.isArray(value) && value.length <= max && value.every((item) => text(item));

// 受保护属性的禁止改动词汇；命中即判冲突，交人工改写。
const PROTECTED_WORDS = {
  subject_shape: ['改变主体形状', '主体形状改', '主体变形', 'reshape', 'resize subject'],
  subject_color: ['改变主体颜色', '主体颜色改', '颜色改为', '换色', 'recolor', 'change the color of the subject'],
  subject_position: ['移动主体', '主体位置移动', '挪动主体', 'move the subject', 'reposition'],
  non_target_structure: ['重画非目标', '非目标部件全部重画', '改变非目标结构', '重画所有部件'],
  camera_view: ['改变视角', '变换视角', '旋转镜头'],
  background: ['替换背景', '改变背景', '更换背景'],
  lighting: ['改变整体光照', '全图增亮', '全图变亮', '改变全局照明'],
  non_target_text: ['改写非目标文字', '删除所有文字', '更改全部文字'],
  non_target_count: ['增加非目标部件', '删除非目标部件', '改变非目标数量'],
};

export function parsePlan(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw fail('INVALID_PLAN');
  if (Object.keys(value).some((key) => !PLAN_FIELDS.has(key))) throw fail('UNKNOWN_FIELD');
  for (const key of ['subject', 'preserves', 'variants']) if (!(key in value)) throw fail('INVALID_PLAN');
  if (!value.subject || typeof value.subject !== 'object' || Array.isArray(value.subject) || !text(value.subject.kind, 100)) throw fail('INVALID_SUBJECT');
  if (Object.keys(value.subject).some((key) => !['kind', 'attributes'].includes(key))) throw fail('UNKNOWN_FIELD');
  if (!textList(value.subject.attributes)) throw fail('INVALID_ATTRIBUTE');
  if (!textList(value.preserves)) throw fail('INVALID_PRESERVES');
  if (!Array.isArray(value.variants) || !value.variants.length) throw fail('PLAN_EMPTY');
  if (value.variants.length > 5) throw fail('TOO_MANY_VARIANTS');
  const variants = value.variants.map((variant) => {
    if (!variant || typeof variant !== 'object' || Array.isArray(variant)) throw fail('INVALID_VARIANT');
    if (Object.keys(variant).some((key) => !['instruction', 'changes', 'preserves'].includes(key))) throw fail('UNKNOWN_FIELD');
    if (typeof variant.instruction !== 'string' || !variant.instruction.trim()) throw fail('EMPTY_INSTRUCTION');
    if (variant.instruction.length > 4000) throw fail('INSTRUCTION_TOO_LONG');
    if (!textList(variant.preserves)) throw fail('INVALID_PRESERVES');
    if (!textList(variant.changes) || !variant.changes.length) throw fail('INVALID_CHANGES');
    return { instruction: variant.instruction.trim(), changes: variant.changes, preserves: variant.preserves };
  });
  return { subject: { kind: value.subject.kind, attributes: value.subject.attributes }, preserves: value.preserves, variants };
}

export function screenInstructions({ preserve = [], instructions = [] }) {
  if (!Array.isArray(instructions) || !instructions.length) return { ok: false, code: 'NO_VARIANTS' };
  if (instructions.length > MAX_INSTRUCTIONS) return { ok: false, code: 'TOO_MANY_VARIANTS' };
  const seen = new Set();
  for (const raw of instructions) {
    if (typeof raw !== 'string' || !raw.trim()) return { ok: false, code: 'EMPTY_INSTRUCTION' };
    if (raw.length > 4000) return { ok: false, code: 'INSTRUCTION_TOO_LONG' };
    if (/https?:\/\//i.test(raw)) return { ok: false, code: 'INSTRUCTION_CONTAINS_URL' };
    if (/(?:^|[\s,，;；])(?:size|quality|n|model|output_format|response_format|moderation)\s*=/i.test(raw)) return { ok: false, code: 'INSTRUCTION_CONTAINS_PARAMETER' };
    const normalized = raw.trim().replace(/\s+/g, ' ');
    if (seen.has(normalized)) return { ok: false, code: 'DUPLICATE_INSTRUCTION' };
    seen.add(normalized);
    for (const attribute of preserve) {
      const words = PROTECTED_WORDS[attribute] ?? [];
      if (words.some((word) => {
        let at = normalized.indexOf(word);
        while (at >= 0) { const prefix = normalized.slice(Math.max(0, at - 12), at); if (!/(?:不得|不要|禁止|不能|不允许|不|勿|不得用)[^，。；;]{0,7}$/.test(prefix)) return true; at = normalized.indexOf(word, at + word.length); }
        return false;
      })) return { ok: false, code: 'PROTECTED_ATTRIBUTE_CONFLICT', attribute };
    }
  }
  return { ok: true, code: null };
}

const VERDICTS = new Set(['pass', 'fail', 'uncertain']);

// 审核结论只是建议：pass 不等于批准，uncertain 一律转人工。
export function parseVerdict(value, { visibilityRequired = false } = {}) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return { verdict: 'uncertain', reason_code: 'SCHEMA_INVALID', needs_human: true, approved: false, auto_approve_permitted: false };
  if (Object.keys(value).some((key) => !['verdict', 'reason_code', 'notes', 'defect_visibility'].includes(key))) return { verdict: 'uncertain', reason_code: 'SCHEMA_INVALID', needs_human: true, approved: false, auto_approve_permitted: false };
  if (!VERDICTS.has(value.verdict) || typeof value.reason_code !== 'string' || !/^[A-Z][A-Z0-9_]{0,99}$/.test(value.reason_code)) return { verdict: 'uncertain', reason_code: 'SCHEMA_INVALID', needs_human: true, approved: false, auto_approve_permitted: false };
  if (value.notes !== undefined && (typeof value.notes !== 'string' || value.notes.length > 1000)) return { verdict: 'uncertain', reason_code: 'SCHEMA_INVALID', needs_human: true, approved: false, auto_approve_permitted: false };
  if (value.verdict !== 'pass' && value.reason_code === 'MATCHES_INSTRUCTION') return { verdict: 'uncertain', reason_code: 'CONTRADICTORY_VERDICT', needs_human: true, approved: false, auto_approve_permitted: false };
  if (value.verdict === 'pass' && value.reason_code !== 'MATCHES_INSTRUCTION') return { verdict: 'uncertain', reason_code: 'CONTRADICTORY_VERDICT', needs_human: true, approved: false, auto_approve_permitted: false };
  const visibility = value.defect_visibility;
  if (visibility !== undefined && !['visible', 'subtle', 'not_visible'].includes(visibility)) return { verdict: 'uncertain', reason_code: 'SCHEMA_INVALID', needs_human: true, approved: false, auto_approve_permitted: false };
  if (visibilityRequired && visibility === undefined) return { verdict: 'uncertain', reason_code: 'VISIBILITY_NOT_ASSESSED', needs_human: true, approved: false, auto_approve_permitted: false };
  let verdict = value.verdict; let reason = value.reason_code;
  if (visibilityRequired && verdict === 'pass' && visibility === 'subtle') { verdict = 'fail'; reason = 'DEFECT_TOO_SUBTLE'; }
  if (visibilityRequired && verdict === 'pass' && visibility === 'not_visible') { verdict = 'uncertain'; reason = 'NOT_VISIBLE'; }
  return { verdict, reason_code: reason, notes: value.notes ?? '', ...(visibility !== undefined ? { defect_visibility: visibility } : {}), needs_human: verdict === 'uncertain', approved: false, auto_approve_permitted: false };
}
