import { useEffect, useState, type CSSProperties } from 'react';
import { useTranslation } from 'react-i18next';
import { sortProvidersForRemote, type RemoteMachineView } from '@shared/remoteMachines';
import { PixelPanel } from './PixelPanel';
import { PixelButton } from './PixelButton';
import { CharacterPicker } from './CharacterPicker';
import { ProviderLogo } from './ProviderLogo';
import { Icon } from './Icon';
import { RemoteFolderPickerModal } from './RemoteFolderPickerModal';
import { useStore, type Agent } from '@/store/store';
import type { OfficeCharacterName } from '@/scene/office/castRoster';
import { type AccentColorName } from '@/design/tokens';
import {
  type AgentProvider,
  type HarnessConfig,
  AGENT_PROVIDER_PRESETS,
  buildSpawnCommand,
  modelsForProvider,
  inferAgentProvider,
  providerPreset,
  isClaudeProvider
} from '@/store/config';
import { useModelCatalog } from '@/hooks/useModelCatalog';

const ACCENTS: AccentColorName[] = ['coral', 'mint', 'sky', 'lemon', 'lilac', 'peach'];

export interface EditAgentModalProps {
  agent: Agent;
  onClose: () => void;
}

/**
 * Compact post-hire editor for Identity / Engine / Briefing. Mirrors the Add
 * Agent fields that matter after spawn; save only patches the durable roster
 * via updateAgent (engine changes apply on the next restart).
 */
export function EditAgentModal({ agent, onClose }: EditAgentModalProps) {
  const { t } = useTranslation();
  const modelCatalogState = useModelCatalog();
  const updateAgent = useStore((s) => s.updateAgent);
  const [config, setConfig] = useState<HarnessConfig | null>(null);
  const [remoteMachines, setRemoteMachines] = useState<RemoteMachineView[]>([]);
  const [folderPickerOpen, setFolderPickerOpen] = useState(false);

  const [name, setName] = useState(agent.name);
  const [character, setCharacter] = useState<OfficeCharacterName>(agent.character);
  const [accent, setAccent] = useState<AccentColorName>(agent.accent);
  const [execTarget, setExecTarget] = useState<'local' | 'remote'>(agent.remoteMachineId ? 'remote' : 'local');
  const [remoteMachineId, setRemoteMachineId] = useState<string>(agent.remoteMachineId ?? '');
  const [cwd, setCwd] = useState<string>(agent.cwd);
  const [provider, setProvider] = useState<AgentProvider>(
    inferAgentProvider(agent.command, agent.provider)
  );
  const [model, setModel] = useState<string | undefined>(agent.model);
  const [description, setDescription] = useState(agent.description);
  const [goal, setGoal] = useState(agent.goal ?? '');

  useEffect(() => {
    void window.cth.getConfig().then(setConfig).catch(() => setConfig(null));
    void window.cth.remoteListMachines?.().then((list) => {
      if (Array.isArray(list)) setRemoteMachines(list);
    }).catch(() => { /* ignore */ });
  }, []);

  // Keep form in sync when the selected agent changes while the modal is open.
  useEffect(() => {
    setName(agent.name);
    setCharacter(agent.character);
    setAccent(agent.accent);
    setExecTarget(agent.remoteMachineId ? 'remote' : 'local');
    setRemoteMachineId(agent.remoteMachineId ?? '');
    setCwd(agent.cwd);
    setProvider(inferAgentProvider(agent.command, agent.provider));
    setModel(agent.model);
    setDescription(agent.description);
    setGoal(agent.goal ?? '');
  }, [agent.id]);

  const isRemoteMode = execTarget === 'remote';
  const selectedRemote = isRemoteMode
    ? (remoteMachines.find((m) => m.id === remoteMachineId) ?? remoteMachines[0] ?? null)
    : null;
  const remoteProviderOrder = isRemoteMode && selectedRemote
    ? sortProvidersForRemote(AGENT_PROVIDER_PRESETS, selectedRemote.detectedClis)
    : { ordered: AGENT_PROVIDER_PRESETS, available: new Set<AgentProvider>() };

  const pickProvider = (id: AgentProvider) => {
    setProvider(id);
    if (isRemoteMode) {
      // Leave Model at CLI default on remote machines so remote config takes precedence.
      setModel(undefined);
      return;
    }
    if (!config) {
      setModel(undefined);
      return;
    }
    const nextModel = isClaudeProvider(id) ? config.defaultModel : config.providerDefaultModels?.[id];
    setModel(nextModel);
  };

  const preset = providerPreset(provider);
  const targetEdited = (isRemoteMode ? (selectedRemote?.id ?? remoteMachineId) : '') !== (agent.remoteMachineId ?? '')
    || cwd.trim() !== agent.cwd;
  // The Engine note is said only once the provider, model, or target differs from the agent's.
  const engineEdited = provider !== inferAgentProvider(agent.command, agent.provider)
    || (model ?? '') !== (agent.model ?? '')
    || targetEdited;

  const save = () => {
    const trimmedName = name.trim() || agent.name;
    const trimmedDescription = description.trim() || 'a fresh harness';
    const trimmedGoal = goal.trim();
    const trimmedCwd = cwd.trim() || (isRemoteMode ? (selectedRemote?.defaultCwd || '~') : agent.cwd);
    const leafProject = trimmedCwd.replace(/[\\/]+$/, '').split(/[\\/]/).filter(Boolean).pop() || trimmedCwd;
    const command = config
      ? buildSpawnCommand(config, model, provider)
      : agent.command;

    updateAgent(agent.id, {
      name: trimmedName,
      character,
      accent,
      provider,
      model,
      command,
      cwd: trimmedCwd,
      project: leafProject,
      remoteMachineId: isRemoteMode ? (selectedRemote?.id ?? (remoteMachineId || undefined)) : undefined,
      remoteMachineName: isRemoteMode ? (selectedRemote?.name ?? agent.remoteMachineName) : undefined,
      remoteMachineMode: isRemoteMode ? (selectedRemote?.mode ?? agent.remoteMachineMode) : undefined,
      description: trimmedDescription,
      goal: trimmedGoal || undefined
    });
    onClose();
  };

  return (
    <div
      onClick={onClose}
      style={{
        position: 'fixed', inset: 0,
        background: 'rgba(26, 19, 32, 0.6)',
        display: 'flex', alignItems: 'center', justifyContent: 'center',
        zIndex: 500
      }}
    >
      {/* Same box as Add Agent (940 / 95vw / 86vh). They are the two halves of
          one job — describe an agent — and a tall narrow dialog next to a wide
          one reads as two unrelated screens. */}
      <div onClick={(e) => e.stopPropagation()} style={{ width: 940, maxWidth: '95vw' }}>
        <PixelPanel variant="dialog" title="EDIT AGENT" style={{ padding: 16 }} noPadding>
          <div style={{
            display: 'flex', flexDirection: 'column', gap: 14,
            padding: 16, maxHeight: '86vh', overflowY: 'auto'
          }}>
            {/* Two columns so the extra width is used rather than padded.
                Identity and Engine are short field lists; Briefing is free
                text and takes the taller side. minHeight keeps the dialog from
                collapsing into a wide thin strip on a small form. flexShrink 0:
                a set minHeight replaces the flex item's automatic minimum, so on
                a short window the column was squeezed under its content and the
                Engine note was drawn over cancel (Kevin's 10-edit.png, 9 Nov
                2026); now the dialog scrolls instead. */}
            <div style={{
              display: 'grid', gridTemplateColumns: 'repeat(2, minmax(0, 1fr))',
              gap: 16, alignItems: 'start', minHeight: 260, flexShrink: 0
            }}>
              <div style={{ display: 'flex', flexDirection: 'column', gap: 14, minWidth: 0 }}>
            <Section label="Identity" hint="name · character · color">
              <Row label="Name">
                <input
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  placeholder="Stanley"
                  style={inputStyle}
                  autoFocus
                />
              </Row>

              <Row label="Character">
                <CharacterPicker
                  value={character}
                  accent={accent}
                  scale={1.5}
                  onPick={(c, displayName) => { setCharacter(c); if (displayName) setName(displayName); }}
                />
              </Row>

              <Row label="Color">
                <div style={{ display: 'flex', gap: 6 }}>
                  {ACCENTS.map((a) => (
                    <button
                      key={a}
                      type="button"
                      onClick={() => setAccent(a)}
                      title={a}
                      style={{
                        width: 28, height: 28,
                        background: `var(--cth-${a})`,
                        boxShadow: accent === a
                          ? 'inset 0 0 0 1.5px var(--cth-ink-500), 0 0 0 2px var(--cth-ink-900)'
                          : 'inset 0 0 0 1px var(--cth-ink-300)',
                        cursor: 'pointer', border: 'none'
                      }}
                    />
                  ))}
                </div>
              </Row>
            </Section>

            <Section label={t('remoteMachines.execTarget')} hint="local · remote · cwd">
              <Row label={t('remoteMachines.execTarget')}>
                <div style={{ display: 'flex', gap: 6 }}>
                  {(['local', 'remote'] as const).map((target) => (
                    <button
                      key={target}
                      type="button"
                      onClick={() => {
                        setExecTarget(target);
                        if (target === 'remote') {
                          const first = remoteMachines.find((m) => m.id === remoteMachineId) ?? remoteMachines[0] ?? null;
                          if (first) {
                            setRemoteMachineId(first.id);
                            if (!agent.remoteMachineId || first.id !== agent.remoteMachineId) {
                              setCwd(first.defaultCwd || '~');
                            }
                          }
                        }
                      }}
                      style={{
                        padding: '3px 10px 1px', border: 'none', cursor: 'pointer',
                        fontFamily: 'var(--cth-font-ui)', fontSize: 'var(--cth-text-base)',
                        background: execTarget === target ? `var(--cth-${accent}-light)` : 'var(--cth-cream-100)',
                        boxShadow: execTarget === target
                          ? 'inset 0 0 0 1.5px var(--cth-ink-500)'
                          : 'inset 0 0 0 1px var(--cth-ink-100)',
                        color: 'var(--cth-ink-900)'
                      }}
                    >
                      {target === 'local' ? t('remoteMachines.targetLocal') : t('remoteMachines.targetRemote')}
                    </button>
                  ))}
                </div>
                {isRemoteMode && (
                  remoteMachines.length > 0 ? (
                    <select
                      value={selectedRemote?.id ?? remoteMachineId}
                      onChange={(e) => {
                        const id = e.target.value;
                        setRemoteMachineId(id);
                        const found = remoteMachines.find((m) => m.id === id);
                        if (found) setCwd(found.defaultCwd || '~');
                      }}
                      style={{ ...inputStyle, fontFamily: 'var(--cth-font-ui)', fontSize: 'var(--cth-text-md)', marginTop: 4 }}
                    >
                      {remoteMachines.map((m) => (
                        <option key={m.id} value={m.id}>
                          {m.name} [{m.mode.toUpperCase()} · {t(`remoteMachines.status_${m.status}`)}]
                        </option>
                      ))}
                    </select>
                  ) : (
                    <span style={{ fontSize: 'var(--cth-text-sm)', color: 'var(--cth-ink-600)' }}>
                      {t('remoteMachines.noneConfigured')}
                    </span>
                  )
                )}
              </Row>
              <Row label={isRemoteMode ? t('remoteMachines.remoteCwdLabel') : 'Working Folder'}>
                <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
                  <input
                    value={cwd}
                    onChange={(e) => setCwd(e.target.value)}
                    placeholder={isRemoteMode ? (selectedRemote?.defaultCwd || '/home/dev/project') : '/path/to/project'}
                    style={{ ...inputStyle, flex: 1, fontFamily: 'var(--cth-font-mono)', fontSize: 'var(--cth-text-base)' }}
                  />
                  {isRemoteMode && selectedRemote && (
                    <PixelButton
                      variant="secondary"
                      size="sm"
                      onClick={() => setFolderPickerOpen(true)}
                    >
                      <span style={{ display: 'inline-flex', gap: 4, alignItems: 'center' }}>
                        <Icon name="folder" /> {t('remoteMachines.browseRemote')}
                      </span>
                    </PixelButton>
                  )}
                </div>
              </Row>
            </Section>

            <Section label="Engine" hint="provider · model · next restart">
              <Row label="Provider">
                {isRemoteMode && selectedRemote && (
                  <div style={{ fontSize: 'var(--cth-text-sm)', color: 'var(--cth-ink-600)', marginBottom: 4 }}>
                    {selectedRemote.detectedClis.length > 0
                      ? `${t('remoteMachines.remoteClisLabel')}: ${selectedRemote.detectedClis.join(', ')}`
                      : t('remoteMachines.providerRemoteUnprobed', { name: selectedRemote.name })}
                  </div>
                )}
                <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                  {remoteProviderOrder.ordered.map((p) => {
                    const active = provider === p.id;
                    const hasRemoteInfo = isRemoteMode && !!selectedRemote && selectedRemote.detectedClis.length > 0;
                    const remoteAvail = !hasRemoteInfo || p.id === 'custom' || remoteProviderOrder.available.has(p.id);
                    return (
                      <button
                        key={p.id}
                        type="button"
                        onClick={() => pickProvider(p.id)}
                        title={hasRemoteInfo ? `${p.label} · ${remoteAvail ? t('remoteMachines.providerRemoteAvailable') : t('remoteMachines.providerRemoteUnavailable')}` : p.label}
                        style={{
                          padding: '3px 8px 1px',
                          background: active ? `var(--cth-${accent}-light)` : 'var(--cth-cream-100)',
                          boxShadow: active
                            ? 'inset 0 0 0 1.5px var(--cth-ink-500)'
                            : 'inset 0 0 0 1px var(--cth-ink-100)',
                          fontFamily: 'var(--cth-font-ui)', fontSize: 'var(--cth-text-base)',
                          color: 'var(--cth-ink-900)', cursor: 'pointer', border: 'none',
                          opacity: remoteAvail || active ? 1 : 0.55,
                          display: 'inline-flex', alignItems: 'center', gap: 6
                        }}
                      >
                        <ProviderLogo provider={p.id} size={14} />
                        {p.label}
                        {hasRemoteInfo && remoteProviderOrder.available.has(p.id) && (
                          <span style={{ fontSize: 'var(--cth-text-xs)', color: 'var(--cth-mint-dark, var(--cth-ink-700))' }}>●</span>
                        )}
                      </button>
                    );
                  })}
                </div>
              </Row>

              {preset.supportsModel && (
                <Row label="Model">
                  <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                    {(() => {
                      const known = modelsForProvider(provider);
                      return model && !known.some((m) => m.id === model)
                        ? [...known, { id: model, label: `${model} (current)` }]
                        : known;
                    })().map((m) => {
                      const active = (model ?? '') === (m.id ?? '');
                      return (
                        <button
                          key={m.label}
                          type="button"
                          onClick={() => setModel(m.id)}
                          title={m.id ?? 'CLI default model'}
                          style={{
                            padding: '3px 8px 1px',
                            background: active ? `var(--cth-${accent}-light)` : 'var(--cth-cream-100)',
                            boxShadow: active
                              ? 'inset 0 0 0 1.5px var(--cth-ink-500)'
                              : 'inset 0 0 0 1px var(--cth-ink-100)',
                            fontFamily: 'var(--cth-font-ui)', fontSize: 'var(--cth-text-base)',
                            color: 'var(--cth-ink-900)', cursor: 'pointer', border: 'none'
                          }}
                        >
                          {m.label}
                        </button>
                      );
                    })}
                  </div>
                  <div style={{ display: 'flex', gap: 6, alignItems: 'center', marginTop: 6 }}>
                    <input
                      type="text"
                      value={model ?? ''}
                      onChange={(e) => setModel(e.target.value.trim() || undefined)}
                      placeholder="Custom model ID (e.g. gemini-4-neon-high)"
                      style={{
                        flex: 1, padding: '4px 6px', background: 'var(--cth-paper-100)', border: 'none',
                        boxShadow: 'inset 0 0 0 1px var(--cth-ink-300)', fontFamily: 'var(--cth-font-mono)',
                        fontSize: 'var(--cth-text-sm)', color: 'var(--cth-ink-900)'
                      }}
                    />
                    <PixelButton
                      variant="secondary"
                      size="sm"
                      disabled={modelCatalogState.refreshing}
                      onClick={() => void modelCatalogState.refresh()}
                    >
                      {modelCatalogState.refreshing ? '…' : '↻'}
                    </PixelButton>
                  </div>
                </Row>
              )}

              {engineEdited && (
                <span data-edit-agent-engine-note style={{ fontSize: 'var(--cth-text-base)', color: 'var(--cth-ink-500)', lineHeight: '16px' }}>
                  Engine changes are saved for the next restart. Use Command Center → Floor to restart a live session onto a new provider/model now.
                </span>
              )}
            </Section>

              </div>
              <div style={{ minWidth: 0 }}>
            <Section label="Briefing" hint="description · goal">
              <Row label="Description">
                <input
                  value={description}
                  onChange={(e) => setDescription(e.target.value)}
                  placeholder="what is this agent for"
                  style={inputStyle}
                />
              </Row>

              <Row label="Goal (optional)">
                <textarea
                  value={goal}
                  onChange={(e) => setGoal(e.target.value)}
                  placeholder="long-running directive injected on every prompt"
                  rows={4}
                  style={{ ...inputStyle, fontFamily: 'var(--cth-font-ui)', resize: 'vertical', minHeight: 200 }}
                />
              </Row>
            </Section>
              </div>
            </div>

            <div data-edit-agent-actions style={{ display: 'flex', gap: 8, justifyContent: 'flex-end', marginTop: 4, flexShrink: 0 }}>
              <PixelButton variant="ghost" size="md" onClick={onClose}>cancel</PixelButton>
              <div style={{ flex: 1 }} />
              <PixelButton variant="primary" size="md" onClick={save}>save changes</PixelButton>
            </div>
          </div>
        </PixelPanel>
      </div>
      {folderPickerOpen && selectedRemote && (
        <RemoteFolderPickerModal
          machine={selectedRemote}
          initialPath={cwd.trim() || selectedRemote.defaultCwd || '~'}
          onSelect={(selected) => {
            setCwd(selected);
            setFolderPickerOpen(false);
          }}
          onClose={() => setFolderPickerOpen(false)}
        />
      )}
    </div>
  );
}

const inputStyle: CSSProperties = {
  width: '100%',
  padding: '6px 8px 4px',
  background: 'var(--cth-paper-100)',
  border: 'none',
  boxShadow: 'inset 0 0 0 1px var(--cth-ink-100)',
  fontFamily: 'var(--cth-font-ui)',
  fontSize: 'var(--cth-text-lg)',
  color: 'var(--cth-ink-900)',
  outline: 'none',
  boxSizing: 'border-box'
};

function Section({
  label,
  hint,
  children
}: {
  label: string;
  hint: string;
  children: React.ReactNode;
}) {
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
      <div style={{ display: 'flex', alignItems: 'baseline', gap: 8 }}>
        <span style={{
          fontFamily: 'var(--cth-font-label)',
          fontSize: 'var(--cth-text-xs)', lineHeight: 'var(--cth-lh-xs)',
          color: 'var(--cth-ink-900)',
          textTransform: 'uppercase'
        }}>{label}</span>
        <span style={{ fontSize: 'var(--cth-text-sm)', color: 'var(--cth-ink-500)' }}>{hint}</span>
      </div>
      {children}
    </div>
  );
}

function Row({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <label style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
      <span style={{
        fontFamily: 'var(--cth-font-label)',
        fontSize: 'var(--cth-text-xs)', lineHeight: 'var(--cth-lh-xs)',
        color: 'var(--cth-ink-700)',
        textTransform: 'uppercase'
      }}>{label}</span>
      {children}
    </label>
  );
}
