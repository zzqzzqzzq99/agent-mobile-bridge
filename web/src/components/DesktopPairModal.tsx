import React, { useEffect, useState } from 'react';
import { Copy, Check, QrCode, X, RefreshCw } from 'lucide-react';
import { api } from '../api';

interface DesktopPairModalProps {
  open: boolean;
  onClose: () => void;
}

export const DesktopPairModal: React.FC<DesktopPairModalProps> = ({ open, onClose }) => {
  const [loading, setLoading] = useState(false);
  const [mobileUrl, setMobileUrl] = useState('');
  const [tunnelLabel, setTunnelLabel] = useState('');
  const [qrSvg, setQrSvg] = useState('');
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState('');

  const loadPairing = async () => {
    setLoading(true);
    setError('');
    try {
      const res = await api.getPairing();
      setMobileUrl(res.mobileUrl);
      setTunnelLabel(res.tunnelLabel || (res.publicBase ? '公网隧道' : '本地局域网'));
      setQrSvg(res.qrSvg);
    } catch (err) {
      setError(err instanceof Error ? err.message : '获取配对二维码失败');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    if (open) {
      void loadPairing();
    }
  }, [open]);

  if (!open) return null;

  const handleCopy = async () => {
    if (!mobileUrl) return;
    try {
      await navigator.clipboard.writeText(mobileUrl);
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    } catch {
      // ignore
    }
  };

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal-sheet pair-modal-sheet" onClick={(e) => e.stopPropagation()}>
        <div className="drawer-header">
          <div className="drawer-title">
            <QrCode size={18} />
            <span>扫码连接手机（连上后自动收起）</span>
          </div>
          <button className="icon-btn" onClick={onClose} aria-label="关闭">
            <X size={20} />
          </button>
        </div>

        <div className="modal-body pair-modal-body">
          <p className="pair-modal-sub">
            打开手机「双模工作台」App 扫码连接。连上后本弹窗会自动关闭，电脑屏幕将实时同步显示手机指令、思维链与执行日志。
          </p>

          {error && <div className="login-error">{error}</div>}

          <div className="pair-qr-box">
            {loading && !qrSvg ? (
              <div className="empty-hint">正在生成二维码…</div>
            ) : qrSvg ? (
              <div className="pair-qr-svg" dangerouslySetInnerHTML={{ __html: qrSvg }} />
            ) : (
              <div className="empty-hint">暂未生成二维码</div>
            )}
          </div>

          {tunnelLabel && <div className="pair-tunnel-pill">当前通道：{tunnelLabel}</div>}

          {mobileUrl && <div className="pair-url-box">{mobileUrl}</div>}

          <div className="pair-modal-actions">
            <button className="btn-chip" onClick={() => void loadPairing()} disabled={loading}>
              <RefreshCw size={13} className={loading ? 'spin' : ''} /> 刷新链接
            </button>
            <button className="btn-chip" onClick={() => void handleCopy()} disabled={!mobileUrl}>
              {copied ? <Check size={13} /> : <Copy size={13} />}
              {copied ? '已复制' : '复制地址'}
            </button>
            <button className="btn-chip primary" onClick={onClose}>
              进入实时工作台
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
