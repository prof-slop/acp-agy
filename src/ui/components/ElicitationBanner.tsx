import React, { memo, useState } from 'react';
import type {
  AgentDescriptor,
  ElicitationContentValue,
  ElicitationProperty,
  ElicitationResponse,
  ElicitationSchema,
  PendingElicitation,
  SessionRecord,
} from '../types';

/**
 * #156: ACP form elicitation. Agents (e.g. OpenCode's `question` tool) send a
 * `requestedSchema`; the pane renders it as a small form and answers with
 * `{ action: 'accept', content }` or `{ action: 'cancel' }`. Card chrome
 * reuses the permission banner classes so questions and approvals look alike.
 */

export interface ElicitationOptionView {
  value: string;
  title: string;
  description?: string;
}

/** Options for a single-select (enum/oneOf) or multi-select (items) field. */
export function elicitationOptions(
  prop: Pick<ElicitationProperty, 'oneOf' | 'enum'> | null | undefined,
): ElicitationOptionView[] {
  if (!prop) return [];
  if (Array.isArray(prop.oneOf) && prop.oneOf.length > 0) {
    return prop.oneOf.map((o) => ({
      value: String(o.const),
      title: o.title || String(o.const),
      description: o.description,
    }));
  }
  if (Array.isArray(prop.enum) && prop.enum.length > 0) {
    return prop.enum.map((v) => ({ value: String(v), title: String(v) }));
  }
  return [];
}

function multiSelectOptions(prop: ElicitationProperty): ElicitationOptionView[] {
  return elicitationOptions({ oneOf: prop.items?.anyOf, enum: prop.items?.enum });
}

/** Seed form state from schema defaults (booleans/multi default off/empty). */
export function initialElicitationValues(
  schema: ElicitationSchema | null | undefined,
): Record<string, unknown> {
  const values: Record<string, unknown> = {};
  for (const [key, prop] of Object.entries(schema?.properties || {})) {
    if (prop.type === 'boolean') {
      values[key] = typeof prop.default === 'boolean' ? prop.default : false;
    } else if (prop.type === 'array') {
      values[key] = Array.isArray(prop.default) ? prop.default.map(String) : [];
    } else if (prop.type === 'number' || prop.type === 'integer') {
      values[key] = prop.default != null && prop.default !== '' ? String(prop.default) : '';
    } else {
      values[key] = typeof prop.default === 'string' ? prop.default : '';
    }
  }
  return values;
}

/**
 * Build the accept `content` from raw form values. Empty strings and
 * unanswered fields are omitted; numbers are parsed (integers truncated).
 * A required field is satisfied by its own value or by a non-empty
 * `<key>_custom` companion (OpenCode semantics: custom replaces/adds).
 */
export function collectElicitationContent(
  schema: ElicitationSchema | null | undefined,
  values: Record<string, unknown>,
): { content: Record<string, ElicitationContentValue>; missing: string[] } {
  const content: Record<string, ElicitationContentValue> = {};
  for (const [key, prop] of Object.entries(schema?.properties || {})) {
    const raw = values[key];
    if (raw === undefined || raw === null) continue;
    if (prop.type === 'number' || prop.type === 'integer') {
      if (typeof raw === 'string' && raw.trim() === '') continue;
      const n = typeof raw === 'number' ? raw : Number(raw);
      if (!Number.isFinite(n)) continue;
      content[key] = prop.type === 'integer' ? Math.trunc(n) : n;
    } else if (prop.type === 'boolean') {
      if (typeof raw === 'boolean') content[key] = raw;
    } else if (prop.type === 'array') {
      if (Array.isArray(raw) && raw.length > 0) content[key] = raw.map(String);
    } else if (typeof raw === 'string') {
      if (raw !== '') content[key] = raw;
    } else if (typeof raw === 'number' && Number.isFinite(raw)) {
      content[key] = raw;
    } else if (typeof raw === 'boolean') {
      content[key] = raw;
    }
  }
  const required = Array.isArray(schema?.required) ? schema.required : [];
  const missing = required.filter((key) => !(key in content) && !(`${key}_custom` in content));
  return { content, missing };
}

interface ElicitationBannerProps {
  elicitations: PendingElicitation[];
  activeSessionId: string | null;
  sessions: SessionRecord[];
  agents: AgentDescriptor[];
  onRespond: (elicitationId: string, response: ElicitationResponse) => void;
  onJumpToSession: (sessionId: string) => void;
}

export const ElicitationBanner = memo(function ElicitationBanner({
  elicitations,
  activeSessionId,
  sessions,
  agents,
  onRespond,
  onJumpToSession,
}: ElicitationBannerProps) {
  if (elicitations.length === 0) return null;
  const agentName = (id: string) => agents.find((a) => a.id === id)?.name || id;
  const sessionTitle = (sid: string) => sessions.find((s) => s.sessionId === sid)?.title || sid;

  return (
    <section className="perm-banner" aria-label="Agent questions">
      {elicitations.map((elicitation) => (
        <ElicitationCard
          key={elicitation.elicitationId}
          elicitation={elicitation}
          agentName={agentName(elicitation.agentId)}
          isOtherSession={!!activeSessionId && elicitation.sessionId !== activeSessionId}
          sessionTitle={sessionTitle(elicitation.sessionId)}
          onRespond={onRespond}
          onJumpToSession={onJumpToSession}
        />
      ))}
    </section>
  );
});

function ElicitationCard({
  elicitation,
  agentName,
  isOtherSession,
  sessionTitle,
  onRespond,
  onJumpToSession,
}: {
  elicitation: PendingElicitation;
  agentName: string;
  isOtherSession: boolean;
  sessionTitle: string;
  onRespond: (elicitationId: string, response: ElicitationResponse) => void;
  onJumpToSession: (sessionId: string) => void;
}) {
  const schema = elicitation.requestedSchema;
  const properties = schema?.properties || {};
  const required = new Set(Array.isArray(schema?.required) ? schema.required : []);
  const [values, setValues] = useState<Record<string, unknown>>(() => initialElicitationValues(schema));
  const { content, missing } = collectElicitationContent(schema, values);

  const setValue = (key: string, value: unknown) => setValues((prev) => ({ ...prev, [key]: value }));

  const submit = () => {
    if (missing.length === 0) {
      onRespond(elicitation.elicitationId, { action: 'accept', content });
    }
  };

  const customKeyFor = (key: string): string | null => {
    const ck = `${key}_custom`;
    const cp = properties[ck];
    return cp && cp.type === 'string' && elicitationOptions(cp).length === 0 ? ck : null;
  };

  const renderCustom = (customKey: string) => {
    const cp = properties[customKey];
    return (
      <label className="elicit-field" key={customKey}>
        <span className="elicit-field-title">{cp.title || 'Custom answer'}</span>
        <input
          type="text"
          className="elicit-input"
          value={typeof values[customKey] === 'string' ? (values[customKey] as string) : ''}
          onChange={(e) => setValue(customKey, e.target.value)}
        />
      </label>
    );
  };

  const renderField = (key: string, prop: ElicitationProperty) => {
    const title = prop.title || key;
    const requiredMark = required.has(key) ? ' *' : '';
    const hint = prop.description ? <span className="elicit-field-hint">{prop.description}</span> : null;
    const customKey = customKeyFor(key);

    if (prop.type === 'boolean') {
      return (
        <div className="elicit-field" key={key}>
          <label className="elicit-option">
            <input
              type="checkbox"
              checked={values[key] === true}
              onChange={(e) => setValue(key, e.target.checked)}
            />
            <span>
              {title}
              {requiredMark}
              {hint}
            </span>
          </label>
        </div>
      );
    }

    if (prop.type === 'array') {
      const options = multiSelectOptions(prop);
      const selected = Array.isArray(values[key]) ? (values[key] as string[]) : [];
      return (
        <fieldset className="elicit-field" key={key}>
          <legend className="elicit-field-title">
            {title}
            {requiredMark}
          </legend>
          {hint}
          <span className="elicit-options">
            {options.map((opt) => (
              <label className="elicit-option" key={opt.value}>
                <input
                  type="checkbox"
                  checked={selected.includes(opt.value)}
                  onChange={(e) =>
                    setValue(key, e.target.checked ? [...selected, opt.value] : selected.filter((v) => v !== opt.value))
                  }
                />
                <span>
                  {opt.title}
                  {opt.description && <span className="elicit-option-desc">{opt.description}</span>}
                </span>
              </label>
            ))}
          </span>
          {customKey && renderCustom(customKey)}
        </fieldset>
      );
    }

    const options = elicitationOptions(prop);
    if (options.length > 0) {
      return (
        <fieldset className="elicit-field" key={key}>
          <legend className="elicit-field-title">
            {title}
            {requiredMark}
          </legend>
          {hint}
          <span className="elicit-options">
            {options.map((opt) => (
              <label className="elicit-option" key={opt.value}>
                <input
                  type="radio"
                  name={`elicit-${elicitation.elicitationId}-${key}`}
                  checked={values[key] === opt.value}
                  onChange={() => setValue(key, opt.value)}
                />
                <span>
                  {opt.title}
                  {opt.description && <span className="elicit-option-desc">{opt.description}</span>}
                </span>
              </label>
            ))}
          </span>
          {customKey && renderCustom(customKey)}
        </fieldset>
      );
    }

    if (prop.type === 'number' || prop.type === 'integer') {
      return (
        <label className="elicit-field" key={key}>
          <span className="elicit-field-title">
            {title}
            {requiredMark}
          </span>
          {hint}
          <input
            type="number"
            className="elicit-input"
            step={prop.type === 'integer' ? '1' : 'any'}
            min={typeof prop.minimum === 'number' ? prop.minimum : undefined}
            max={typeof prop.maximum === 'number' ? prop.maximum : undefined}
            value={typeof values[key] === 'string' ? (values[key] as string) : ''}
            onChange={(e) => setValue(key, e.target.value)}
          />
        </label>
      );
    }

    const inputType = prop.format === 'date' ? 'date' : prop.format === 'email' ? 'email' : prop.format === 'uri' ? 'url' : 'text';
    return (
      <label className="elicit-field" key={key}>
        <span className="elicit-field-title">
          {title}
          {requiredMark}
        </span>
        {hint}
        <input
          type={inputType}
          className="elicit-input"
          maxLength={typeof prop.maxLength === 'number' ? prop.maxLength : undefined}
          value={typeof values[key] === 'string' ? (values[key] as string) : ''}
          onChange={(e) => setValue(key, e.target.value)}
        />
        {customKey && renderCustom(customKey)}
      </label>
    );
  };

  const fieldKeys = Object.keys(properties).filter(
    (key) => !(key.endsWith('_custom') && properties[key.slice(0, -'_custom'.length)]),
  );

  return (
    <form
      className="perm-card"
      aria-label={elicitation.message || 'Agent question'}
      onSubmit={(e) => {
        e.preventDefault();
        submit();
      }}
    >
      <div className="perm-head">
        <span>{elicitation.message || 'Agent question'}</span>
        <span className="perm-agent">{agentName}</span>
      </div>
      {isOtherSession && (
        <div className="perm-origin">
          <span className="perm-origin-label">From {sessionTitle}</span>
          <button type="button" className="perm-btn perm-view" onClick={() => onJumpToSession(elicitation.sessionId)}>
            View session
          </button>
        </div>
      )}
      {schema?.title && <div className="elicit-schema-title">{schema.title}</div>}
      {schema?.description && <div className="elicit-schema-desc">{schema.description}</div>}
      <div className="elicit-fields">{fieldKeys.map((key) => renderField(key, properties[key]))}</div>
      <div className="perm-actions elicit-actions">
        <button type="submit" className="perm-btn primary" disabled={missing.length > 0}>
          Answer
        </button>
        <button
          type="button"
          className="perm-btn"
          onClick={() => onRespond(elicitation.elicitationId, { action: 'cancel' })}
        >
          Cancel
        </button>
      </div>
    </form>
  );
}
