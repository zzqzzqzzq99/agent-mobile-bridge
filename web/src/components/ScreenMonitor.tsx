import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Monitor, Maximize2, Pause, Play, RefreshCw, X, LayoutGrid, EyeOff } from 'lucide-react';
import { api } from '../api';
import type { ScreenSource } from '../types';

interface ScreenMonitorProps {
  open: boolean;
  onClose: () => void;
}

export const ScreenMonitor: React.FC<ScreenMonitorProps> = ({ open, onClose }) => {
  const [sources, setSources] = useState<ScreenSource[]>([]);
  const [sourceId, setSourceId] = useState<string>('monitor:primary');
  const [autoRefresh, setAutoRefresh] = useState<boolean>(true);
  const [imgUrl, setImgUrl] = useState<string>('');
  const [hdUrl, setHdUrl] = useState<string>('');
  const [fullscreen, setFullscreen] = useState<boolean>(false);
  const [loading, setLoading] = useState<boolean>(false);
  const [error, setError] = useState<string>('');
  const [notice, setNotice] = useState<string>('');
  const [ctrlBusy, setCtrlBusy] = useState<boolean>(false);
  const [updatedAt, setUpdatedAt] = useState<string>('');

  const prevUrlRef = useRef<string>('');
  const prevHdUrlRef = useRef<string>('');
  const inFlightRef = useRef<boolean>(false);

  const loadSources = useCallback(async () => {
    try {
      const res = await api.getScreenSources();
      setSources(res.sources);
      if (res.sources.length > 0 && !res.sources.some((s) => s.id === sourceId)) {
        setSourceId(res.sources[0].id);
      }
    } catch {
      // keep default primary monitor
    }
  }, [sourceId]);

  const captureFrame = useCallback(
    async (hd = false) => {
      if (inFlightRef.current && !hd) return;
      if (!hd) inFlightRef.current = true;
      setLoading(true);
      try {
        const blob = await api.fetchScreenBlob({
          sourceId,
          width: hd ? 1440 : 960,
          quality: hd ? 80 : 62
        });
        const nextUrl = URL.createObjectURL(blob);
        if (hd) {
          if (prevHdUrlRef.current) URL.revokeObjectURL(prevHdUrlRef.current);
          prevHdUrlRef.current = nextUrl;
          setHdUrl(nextUrl);
        } else {
          if (prevUrlRef.current) URL.revokeObjectURL(prevUrlRef.current);
          prevUrlRef.current = nextUrl;
          setImgUrl(nextUrl);
        }
        setError('');
        const now = new Date();
        setUpdatedAt(
          `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}:${String(
            now.getSeconds()
          ).padStart(2, '0')}`
        );
      } catch (err) {
        setError(err instanceof Error ? err.message : '抓屏失败，请确认电脑未锁屏');
      } finally {
        setLoading(false);
        if (!hd) inFlightRef.current = false;
      }
    },
    [sourceId]
  );

  useEffect(() => {
    if (!open) return;
    void loadSources();
    void captureFrame(false);
  }, [open, loadSources, captureFrame]);

  useEffect(() => {
    if (!open || !autoRefresh) return;
    const timer = window.setInterval(() => {
      if (!document.hidden && !fullscreen) {
        void captureFrame(false);
      }
    }, 3000);
    return () => window.clearInterval(timer);
  }, [open, autoRefresh, fullscreen, captureFrame]);

  useEffect(() => {
    return () => {
      if (prevUrlRef.current) URL.revokeObjectURL(prevUrlRef.current);
      if (prevHdUrlRef.current) URL.revokeObjectURL(prevHdUrlRef.current);
    };
  }, []);

  if (!open) return null;

  const openFullscreen = () => {
    setFullscreen(true);
    void captureFrame(true);
  };

  const runWindowAction = async (
    action: 'tile_ai' | 'focus_antigravity' | 'focus_codex' | 'focus_workbench' | 'hide_qr'
  ) => {
    setCtrlBusy(true);
    setNotice('');
    try {
      const res = await api.controlWindow(action);
      setNotice(res.message);
      // Switch monitor preview to full primary screen for side-by-side tiling
      if (action === 'tile_ai' && sources.length > 0) {
        const primary = sources.find((s) => s.kind === 'monitor');
        if (primary) setSourceId(primary.id);
      }
      window.setTimeout(() => {
        void loadSources();
        void captureFrame(false);
      }, 350);
      window.setTimeout(() => setNotice(''), 3000);
    } catch (err) {
      setError(err instanceof Error ? err.message : '窗口控制失败');
    } finally {
      setCtrlBusy(false);
    }
  };

  return (
    <>
      <section className="monitor-panel">
        <div className="monitor-toolbar">
          <div className="monitor-source-wrap">
            <Monitor size={14} />
            <select
              value={sourceId}
              onChange={(e) => {
                setSourceId(e.target.value);
              }}
              aria-label="选择监控画面"
            >
              {sources.length === 0 ? (
                <option value="monitor:primary">主屏幕</option>
              ) : (
                sources.map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.kind === 'monitor' ? '🖥 ' : '🪟 '}
                    {s.title}
                  </option>
                ))
              )}
            </select>
          </div>

          <div className="monitor-btns">
            <button
              className={`mon-btn ${autoRefresh ? 'active' : ''}`}
              onClick={() => setAutoRefresh((v) => !v)}
              title={autoRefresh ? '暂停自动刷新' : '开启 3 秒自动刷新'}
            >
              {autoRefresh ? <Pause size={13} /> : <Play size={13} />}
              <span>{autoRefresh ? '3s' : '暂停'}</span>
            </button>
            <button className="mon-btn" onClick={() => void captureFrame(false)} title="立即刷新">
              <RefreshCw size={13} className={loading ? 'spin' : ''} />
            </button>
            <button className="mon-btn" onClick={openFullscreen} title="高清全屏查看">
              <Maximize2 size={13} />
            </button>
            <button className="mon-btn" onClick={onClose} title="收起监控屏">
              <X size={14} />
            </button>
          </div>
        </div>

        <div className="monitor-actions-bar">
          <button
            className="win-chip"
            disabled={ctrlBusy}
            onClick={() => void runWindowAction('focus_workbench')}
          >
            实时工作台
          </button>
          <button
            className="win-chip"
            disabled={ctrlBusy}
            onClick={() => void runWindowAction('tile_ai')}
          >
            <LayoutGrid size={12} /> 双AI并排
          </button>
          <button
            className="win-chip agy"
            disabled={ctrlBusy}
            onClick={() => void runWindowAction('focus_antigravity')}
          >
            Antigravity置顶
          </button>
          <button
            className="win-chip codex"
            disabled={ctrlBusy}
            onClick={() => void runWindowAction('focus_codex')}
          >
            Codex置顶
          </button>
          <button
            className="win-chip"
            disabled={ctrlBusy}
            onClick={() => void runWindowAction('hide_qr')}
          >
            <EyeOff size={12} /> 收起扫码页
          </button>
        </div>

        {notice && <div className="monitor-notice">{notice}</div>}

        <div className="monitor-viewport" onClick={openFullscreen}>
          {error ? (
            <div className="monitor-error">{error}</div>
          ) : imgUrl ? (
            <img src={imgUrl} alt="电脑实时快照" className="monitor-img" />
          ) : (
            <div className="monitor-loading">正在抓取电脑画面…</div>
          )}
          {updatedAt && <span className="monitor-ts">{updatedAt} · 点击放大</span>}
        </div>
      </section>

      {fullscreen && (
        <div className="monitor-lightbox" onClick={() => setFullscreen(false)}>
          <div className="lightbox-bar" onClick={(e) => e.stopPropagation()}>
            <span>高清画面（可双指缩放）{updatedAt ? ` · ${updatedAt}` : ''}</span>
            <div className="monitor-btns">
              <button className="mon-btn" onClick={() => void captureFrame(true)}>
                <RefreshCw size={14} className={loading ? 'spin' : ''} />
                <span>刷新高清</span>
              </button>
              <button className="mon-btn" onClick={() => setFullscreen(false)}>
                <X size={16} />
              </button>
            </div>
          </div>
          <div className="lightbox-scroll" onClick={(e) => e.stopPropagation()}>
            <img src={hdUrl || imgUrl} alt="高清电脑画面" className="lightbox-img" />
          </div>
        </div>
      )}
    </>
  );
};
