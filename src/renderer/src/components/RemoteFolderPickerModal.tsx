import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import { useTranslation } from 'react-i18next';
import {
  isWindowsRemotePath,
  joinRemotePath,
  parseRemoteBreadcrumbs,
  type RemoteDirEntry,
  type RemoteMachineView
} from '@shared/remoteMachines';
import { PixelPanel } from './PixelPanel';
import { PixelButton } from './PixelButton';
import { Icon } from './Icon';

export interface RemoteFolderPickerModalProps {
  machine: Pick<RemoteMachineView, 'id' | 'name' | 'mode' | 'status' | 'defaultCwd' | 'platform'>;
  initialPath?: string;
  onSelect: (path: string) => void;
  onClose: () => void;
}

const inputStyle: CSSProperties = {
  background: 'var(--cth-paper-100)',
  border: 'none',
  boxShadow: 'inset 0 0 0 1px var(--cth-ink-200)',
  padding: '5px 8px',
  fontFamily: 'var(--cth-font-mono)',
  fontSize: 'var(--cth-text-base)',
  color: 'var(--cth-ink-900)',
  outline: 'none'
};

const toolBtnStyle = (active = false, disabled = false): CSSProperties => ({
  border: 'none',
  cursor: disabled ? 'not-allowed' : 'pointer',
  opacity: disabled ? 0.45 : 1,
  padding: '4px 8px',
  background: active ? 'var(--cth-sky-light)' : 'var(--cth-cream-100)',
  boxShadow: active
    ? 'inset 0 0 0 1.5px var(--cth-ink-500)'
    : 'inset 0 0 0 1px var(--cth-ink-200)',
  fontFamily: 'var(--cth-font-ui)',
  fontSize: 'var(--cth-text-sm)',
  color: 'var(--cth-ink-900)',
  display: 'inline-flex',
  alignItems: 'center',
  gap: 4
});

export function RemoteFolderPickerModal({
  machine,
  initialPath,
  onSelect,
  onClose
}: RemoteFolderPickerModalProps) {
  const { t } = useTranslation();
  const startPath = (initialPath ?? '').trim() || machine.defaultCwd || '~';

  const [currentPath, setCurrentPath] = useState<string>(startPath);
  const [pathInput, setPathInput] = useState<string>(startPath);
  const [parentPath, setParentPath] = useState<string | null>(null);
  const [homePath, setHomePath] = useState<string>('~');
  const [platform, setPlatform] = useState<string>(
    machine.platform || (isWindowsRemotePath(startPath) ? 'win32' : '')
  );
  const [entries, setEntries] = useState<RemoteDirEntry[]>([]);
  const [selectedPath, setSelectedPath] = useState<string | null>(null);
  const [showHidden, setShowHidden] = useState<boolean>(false);
  const [loading, setLoading] = useState<boolean>(false);
  const [error, setError] = useState<string | null>(null);

  const [creatingDir, setCreatingDir] = useState<boolean>(false);
  const [newDirName, setNewDirName] = useState<string>('');
  const [mkdirBusy, setMkdirBusy] = useState<boolean>(false);
  const [mkdirError, setMkdirError] = useState<string | null>(null);

  const reqSeqRef = useRef(0);

  const loadDir = useCallback(async (targetPath: string, hidden: boolean) => {
    const seq = ++reqSeqRef.current;
    setLoading(true);
    setError(null);
    setSelectedPath(null);
    try {
      const res = await window.cth.remoteListDir(machine.id, targetPath, hidden);
      if (seq !== reqSeqRef.current) return;
      if (!res || !res.ok) {
        setError(res?.error || t('remoteMachines.probeFailed'));
        setEntries([]);
        return;
      }
      const resolvedCwd = res.cwd || targetPath;
      setCurrentPath(resolvedCwd);
      setPathInput(resolvedCwd);
      setParentPath(res.parent ?? null);
      if (res.home) setHomePath(res.home);
      if (res.platform) setPlatform(res.platform);
      setEntries(Array.isArray(res.entries) ? res.entries : []);
    } catch (e) {
      if (seq !== reqSeqRef.current) return;
      setError(e instanceof Error ? e.message : String(e));
      setEntries([]);
    } finally {
      if (seq === reqSeqRef.current) setLoading(false);
    }
  }, [machine.id, t]);

  useEffect(() => {
    void loadDir(startPath, false);
    // Run on initial open or machine switch
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [machine.id]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      e.preventDefault();
      e.stopImmediatePropagation();
      if (creatingDir) {
        setCreatingDir(false);
        setMkdirError(null);
        return;
      }
      onClose();
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [creatingDir, onClose]);

  const breadcrumbs = useMemo(
    () => parseRemoteBreadcrumbs(currentPath, platform),
    [currentPath, platform]
  );

  const handleToggleHidden = () => {
    const next = !showHidden;
    setShowHidden(next);
    void loadDir(currentPath || pathInput || '~', next);
  };

  const handleJump = () => {
    const target = pathInput.trim();
    if (!target) return;
    void loadDir(target, showHidden);
  };

  const handleCreateDir = async () => {
    const name = newDirName.trim();
    if (!name) {
      setMkdirError(t('remoteMachines.folderPickerErrEmptyName'));
      return;
    }
    if (name.includes('/') || name.includes('\\') || name === '.' || name === '..') {
      setMkdirError(t('remoteMachines.folderPickerErrBadName'));
      return;
    }
    setMkdirBusy(true);
    setMkdirError(null);
    const base = currentPath || pathInput.trim() || '~';
    const fullTarget = joinRemotePath(base, name, platform);
    try {
      const res = await window.cth.remoteMkdir(machine.id, fullTarget);
      if (!res || !res.ok) {
        setMkdirError(res?.error || 'mkdir failed');
        return;
      }
      setCreatingDir(false);
      setNewDirName('');
      const created = res.path || fullTarget;
      await loadDir(currentPath || base, showHidden);
      setSelectedPath(created);
    } catch (e) {
      setMkdirError(e instanceof Error ? e.message : String(e));
    } finally {
      setMkdirBusy(false);
    }
  };

  const effectiveSelection = (selectedPath ?? (error ? pathInput.trim() : currentPath) ?? pathInput.trim()).trim();

  return (
    <div
      onClick={(e) => {
        e.stopPropagation();
        onClose();
      }}
      style={{
        position: 'fixed',
        inset: 0,
        background: 'rgba(26, 19, 32, 0.62)',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        zIndex: 600
      }}
    >
      <div
        onClick={(e) => e.stopPropagation()}
        style={{ width: 680, maxWidth: '94vw' }}
      >
        <PixelPanel
          variant="dialog"
          title={t('remoteMachines.folderPickerTitle', { name: machine.name })}
          noPadding
        >
          <div style={{ display: 'flex', flexDirection: 'column', gap: 10, padding: 14, maxHeight: '82vh' }}>
            {/* Top action toolbar */}
            <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
              <button
                type="button"
                disabled={loading || !parentPath}
                onClick={() => { if (parentPath) void loadDir(parentPath, showHidden); }}
                title={parentPath ?? ''}
                style={toolBtnStyle(false, loading || !parentPath)}
              >
                .. {t('remoteMachines.folderPickerUp')}
              </button>
              <button
                type="button"
                disabled={loading}
                onClick={() => void loadDir(homePath || '~', showHidden)}
                style={toolBtnStyle(false, loading)}
              >
                {t('remoteMachines.folderPickerHome')}
              </button>
              <button
                type="button"
                disabled={loading}
                onClick={() => void loadDir(currentPath || pathInput || '~', showHidden)}
                style={toolBtnStyle(false, loading)}
              >
                ↻ {t('remoteMachines.folderPickerRefresh')}
              </button>
              <button
                type="button"
                disabled={loading}
                onClick={handleToggleHidden}
                style={toolBtnStyle(showHidden, loading)}
              >
                {showHidden ? '✓ ' : ''}{t('remoteMachines.folderPickerShowHidden')}
              </button>
              <div style={{ flex: 1 }} />
              <button
                type="button"
                disabled={loading || Boolean(error)}
                onClick={() => {
                  setCreatingDir((v) => !v);
                  setMkdirError(null);
                  setNewDirName('');
                }}
                style={toolBtnStyle(creatingDir, loading || Boolean(error))}
              >
                <Icon name="plus" /> {t('remoteMachines.folderPickerNewFolder')}
              </button>
            </div>

            {/* Direct path input + Go */}
            <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
              <input
                value={pathInput}
                onChange={(e) => setPathInput(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    handleJump();
                  }
                }}
                placeholder={t('remoteMachines.folderPickerPathPlaceholder')}
                style={{ ...inputStyle, flex: 1 }}
              />
              <PixelButton size="sm" variant="secondary" disabled={loading || !pathInput.trim()} onClick={handleJump}>
                {t('remoteMachines.folderPickerGo')}
              </PixelButton>
            </div>

            {/* Breadcrumbs */}
            {breadcrumbs.length > 0 && !error && (
              <div style={{
                display: 'flex',
                alignItems: 'center',
                gap: 3,
                flexWrap: 'wrap',
                padding: '4px 6px',
                background: 'var(--cth-cream-100)',
                boxShadow: 'inset 0 0 0 1px var(--cth-ink-100)'
              }}>
                {breadcrumbs.map((seg, idx) => {
                  const isLast = idx === breadcrumbs.length - 1;
                  return (
                    <span key={`${seg.path}-${idx}`} style={{ display: 'inline-flex', alignItems: 'center', gap: 3 }}>
                      {idx > 0 && (
                        <span style={{ fontSize: 'var(--cth-text-xs)', color: 'var(--cth-ink-400)' }}>›</span>
                      )}
                      <button
                        type="button"
                        disabled={loading}
                        onClick={() => {
                          setSelectedPath(null);
                          if (!isLast) void loadDir(seg.path, showHidden);
                        }}
                        style={{
                          border: 'none',
                          cursor: isLast ? 'default' : 'pointer',
                          padding: '1px 5px',
                          background: isLast ? 'var(--cth-sky-light)' : 'transparent',
                          fontFamily: 'var(--cth-font-mono)',
                          fontSize: 'var(--cth-text-sm)',
                          color: isLast ? 'var(--cth-ink-900)' : 'var(--cth-ink-700)'
                        }}
                      >
                        {seg.label}
                      </button>
                    </span>
                  );
                })}
              </div>
            )}

            {/* Inline New Folder form */}
            {creatingDir && (
              <div style={{
                display: 'flex',
                flexDirection: 'column',
                gap: 6,
                padding: '8px 10px',
                background: 'var(--cth-cream-100)',
                boxShadow: 'inset 0 0 0 1px var(--cth-ink-300)'
              }}>
                <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
                  <input
                    autoFocus
                    value={newDirName}
                    onChange={(e) => { setNewDirName(e.target.value); setMkdirError(null); }}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') {
                        e.preventDefault();
                        void handleCreateDir();
                      }
                    }}
                    placeholder={t('remoteMachines.folderPickerNewFolderPlaceholder')}
                    style={{ ...inputStyle, flex: 1 }}
                  />
                  <PixelButton size="sm" variant="primary" disabled={mkdirBusy} onClick={() => void handleCreateDir()}>
                    {mkdirBusy ? '…' : t('remoteMachines.folderPickerCreate')}
                  </PixelButton>
                  <PixelButton
                    size="sm"
                    variant="secondary"
                    disabled={mkdirBusy}
                    onClick={() => { setCreatingDir(false); setMkdirError(null); }}
                  >
                    {t('common.cancel')}
                  </PixelButton>
                </div>
                {mkdirError && (
                  <div style={{ fontSize: 'var(--cth-text-sm)', color: 'var(--cth-coral)', fontFamily: 'var(--cth-font-mono)' }}>
                    {mkdirError}
                  </div>
                )}
              </div>
            )}

            {/* Subdirectory List / Error / Loading */}
            <div
              onClick={() => setSelectedPath(null)}
              style={{
                minHeight: 230,
                maxHeight: 320,
                overflowY: 'auto',
                background: 'var(--cth-paper-100)',
                boxShadow: 'inset 0 0 0 1px var(--cth-ink-200)',
                display: 'flex',
                flexDirection: 'column'
              }}
            >
              {loading ? (
                <div style={{ padding: 16, fontSize: 'var(--cth-text-base)', color: 'var(--cth-ink-600)' }}>
                  {t('remoteMachines.folderPickerLoading')}
                </div>
              ) : error ? (
                <div style={{ padding: 14, display: 'flex', flexDirection: 'column', gap: 8 }}>
                  <div style={{
                    padding: '8px 10px',
                    background: 'var(--cth-coral-light)',
                    boxShadow: 'inset 0 0 0 1px var(--cth-coral)',
                    fontFamily: 'var(--cth-font-mono)',
                    fontSize: 'var(--cth-text-sm)',
                    color: 'var(--cth-ink-900)',
                    wordBreak: 'break-word'
                  }}>
                    {error}
                  </div>
                  <div style={{ fontSize: 'var(--cth-text-base)', color: 'var(--cth-ink-600)' }}>
                    {t('remoteMachines.folderPickerErrorFallback')}
                  </div>
                  <div onClick={(e) => e.stopPropagation()}>
                    <PixelButton
                      size="sm"
                      variant="secondary"
                      onClick={() => {
                        void loadDir(pathInput.trim() || currentPath || '~', showHidden);
                      }}
                    >
                      {t('remoteMachines.folderPickerRetry')}
                    </PixelButton>
                  </div>
                </div>
              ) : entries.length === 0 ? (
                <div style={{ padding: 16, fontSize: 'var(--cth-text-base)', color: 'var(--cth-ink-500)' }}>
                  {t('remoteMachines.folderPickerEmpty')}
                </div>
              ) : (
                entries.map((entry) => {
                  const isSelected = selectedPath === entry.path;
                  return (
                    <div
                      key={entry.path}
                      onClick={(e) => {
                        e.stopPropagation();
                        setSelectedPath(entry.path);
                      }}
                      onDoubleClick={(e) => {
                        e.stopPropagation();
                        void loadDir(entry.path, showHidden);
                      }}
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'space-between',
                        gap: 8,
                        padding: '6px 10px',
                        cursor: 'pointer',
                        background: isSelected ? 'var(--cth-sky-light)' : 'transparent',
                        borderBottom: '1px solid var(--cth-cream-200)'
                      }}
                    >
                      <div style={{ display: 'flex', alignItems: 'center', gap: 7, minWidth: 0, flex: 1 }}>
                        <Icon name="folder" />
                        <span
                          title={entry.path}
                          style={{
                            fontFamily: 'var(--cth-font-mono)',
                            fontSize: 'var(--cth-text-base)',
                            color: 'var(--cth-ink-900)',
                            overflow: 'hidden',
                            textOverflow: 'ellipsis',
                            whiteSpace: 'nowrap'
                          }}
                        >
                          {entry.name}
                        </span>
                        {entry.isGitRepo && (
                          <span style={{
                            display: 'inline-flex',
                            alignItems: 'center',
                            gap: 3,
                            padding: '1px 6px',
                            background: 'var(--cth-mint-light)',
                            boxShadow: 'inset 0 0 0 1px var(--cth-mint-700, var(--cth-ink-300))',
                            fontFamily: 'var(--cth-font-mono)',
                            fontSize: 'var(--cth-text-xs)',
                            color: 'var(--cth-ink-900)',
                            flexShrink: 0
                          }}>
                            <Icon name="git" /> {t('remoteMachines.folderPickerGitRepo')}
                          </span>
                        )}
                      </div>
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          void loadDir(entry.path, showHidden);
                        }}
                        style={{
                          border: 'none',
                          cursor: 'pointer',
                          padding: '2px 7px',
                          background: 'var(--cth-cream-100)',
                          boxShadow: 'inset 0 0 0 1px var(--cth-ink-200)',
                          fontFamily: 'var(--cth-font-ui)',
                          fontSize: 'var(--cth-text-xs)',
                          color: 'var(--cth-ink-800)',
                          flexShrink: 0
                        }}
                      >
                        {t('remoteMachines.folderPickerOpen')}
                      </button>
                    </div>
                  );
                })
              )}
            </div>

            {/* Footer: selected path preview + actions */}
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10, flexWrap: 'wrap' }}>
              <div style={{
                flex: 1,
                minWidth: 0,
                display: 'flex',
                alignItems: 'center',
                gap: 6
              }}>
                <span style={{
                  fontFamily: 'var(--cth-font-label)',
                  fontSize: 'var(--cth-text-xs)',
                  color: 'var(--cth-ink-600)',
                  textTransform: 'uppercase',
                  flexShrink: 0
                }}>
                  {t('remoteMachines.folderPickerSelectedLabel')}:
                </span>
                <span
                  title={effectiveSelection}
                  style={{
                    fontFamily: 'var(--cth-font-mono)',
                    fontSize: 'var(--cth-text-sm)',
                    color: 'var(--cth-ink-900)',
                    overflow: 'hidden',
                    textOverflow: 'ellipsis',
                    whiteSpace: 'nowrap'
                  }}
                >
                  {effectiveSelection || '—'}
                </span>
              </div>
              <div style={{ display: 'flex', gap: 6, flexShrink: 0 }}>
                <PixelButton size="md" variant="ghost" onClick={onClose}>
                  {t('common.cancel')}
                </PixelButton>
                <PixelButton
                  size="md"
                  variant="primary"
                  disabled={!effectiveSelection}
                  onClick={() => { if (effectiveSelection) onSelect(effectiveSelection); }}
                >
                  {t('remoteMachines.folderPickerSelect')}
                </PixelButton>
              </div>
            </div>
          </div>
        </PixelPanel>
      </div>
    </div>
  );
}
