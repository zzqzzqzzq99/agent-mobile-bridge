import React, { useEffect, useState } from 'react';
import { Copy, Check, Download, QrCode, X, RefreshCw } from 'lucide-react';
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
      const ta = document.createElement('textarea');
      ta.value = mobileUrl;
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      ta.remove();
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    }
  };

  const handleDownloadQr = () => {
    if (!qrSvg) return;
    const svgBlob = new Blob([qrSvg], { type: 'image/svg+xml;charset=utf-8' });
    const url = URL.createObjectURL(svgBlob);
    const img = new Image();
    img.onload = () => {
      const size = 640;
      const pad = 40;
      const canvas = document.createElement('canvas');
      canvas.width = size;
      canvas.height = size;
      const ctx = canvas.getContext('2d');
      if (ctx) {
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(0, 0, size, size);
        ctx.drawImage(img, pad, pad, size - pad * 2, size - pad * 2);
        const pngUrl = canvas.toDataURL('image/png');
        const a = document.createElement('a');
        a.href = pngUrl;
        a.download = '双模工作台配对二维码.png';
        document.body.appendChild(a);
        a.click();
        a.remove();
      }
      URL.revokeObjectURL(url);
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
    };
    img.src = url;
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
            只要电脑与启动黑框保持运行，此二维码与连接地址持续有效（手机息屏后会自动重连）。可复制地址或保存二维码图片到手机，出门随时复用。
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
            <button className="btn-chip" onClick={handleDownloadQr} disabled={!qrSvg}>
              <Download size={13} /> 下载二维码图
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
