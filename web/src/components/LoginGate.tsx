import React, { useRef, useState } from 'react';
import { Camera, Image as ImageIcon, KeyRound, Link2, ShieldCheck, ArrowLeft } from 'lucide-react';
import {
  getServerUrl,
  getStoredToken,
  isNativeApp,
  parseConnectionInput,
  setServerUrl,
  setStoredToken
} from '../api';
import { QrScannerModal, decodeQrFromImageFile } from './QrScannerModal';

interface LoginGateProps {
  error?: string;
  canCancel?: boolean;
  onCancel?: () => void;
  onAuthenticated: () => void;
}

export const LoginGate: React.FC<LoginGateProps> = ({ error, canCancel, onCancel, onAuthenticated }) => {
  const nativeMode = isNativeApp();
  const [serverUrl, setServerUrlInput] = useState<string>(() => getServerUrl());
  const [token, setTokenInput] = useState<string>(() => getStoredToken() || '');
  const [localError, setLocalError] = useState<string>('');
  const [scannerOpen, setScannerOpen] = useState<boolean>(false);
  const [decodingGallery, setDecodingGallery] = useState<boolean>(false);
  const galleryInputRef = useRef<HTMLInputElement | null>(null);

  const applyDecodedOrPasted = (raw: string, autoConnect: boolean) => {
    const parsed = parseConnectionInput(raw);
    const nextUrl = parsed.serverUrl ?? serverUrl;
    const nextToken = parsed.token ?? token;
    if (parsed.serverUrl) setServerUrlInput(parsed.serverUrl);
    if (parsed.token) setTokenInput(parsed.token);

    if (autoConnect && parsed.token && (!nativeMode || nextUrl)) {
      if (nextUrl) setServerUrl(nextUrl);
      setStoredToken(parsed.token);
      setLocalError('');
      onAuthenticated();
      return true;
    }
    return false;
  };

  const handlePasteLink = (val: string) => {
    if (!val.trim()) return;
    if (val.includes('://') || val.includes('token=')) {
      applyDecodedOrPasted(val, false);
    } else {
      setTokenInput(val);
    }
  };

  const handleQrScan = (decoded: string) => {
    setScannerOpen(false);
    const done = applyDecodedOrPasted(decoded, true);
    if (!done) {
      setLocalError('已识别二维码，请确认地址和访问密钥后点击连接。');
    }
  };

  const handleGalleryPick = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    setDecodingGallery(true);
    setLocalError('');
    try {
      const decoded = await decodeQrFromImageFile(file);
      if (!decoded) {
        setLocalError('未在所选图片中识别到有效二维码，请确认截图完整清晰。');
        return;
      }
      const done = applyDecodedOrPasted(decoded, true);
      if (!done) {
        setLocalError('已识别二维码，请确认地址和访问密钥后点击连接。');
      }
    } catch {
      setLocalError('读取所选图片失败，请换一张截图重试。');
    } finally {
      setDecodingGallery(false);
    }
  };

  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    const parsedFromToken = parseConnectionInput(token);
    const finalUrl = (parsedFromToken.serverUrl || serverUrl).trim();
    const finalToken = (parsedFromToken.token || token).trim();

    if (nativeMode && !finalUrl) {
      setLocalError('请填写电脑公网地址，或直接点击上方「扫码连接电脑」。');
      return;
    }
    if (!finalToken) {
      setLocalError('请填写访问密钥 (Token)，或粘贴完整链接。');
      return;
    }

    if (finalUrl) setServerUrl(finalUrl);
    setStoredToken(finalToken);
    setLocalError('');
    onAuthenticated();
  };

  return (
    <div className="login-gate">
      <div className="login-card">
        {canCancel && onCancel && (
          <button className="login-back-btn" onClick={onCancel} type="button">
            <ArrowLeft size={16} /> 返回工作台
          </button>
        )}
        <div className="login-icon">
          <ShieldCheck size={32} />
        </div>
        <h1>双模工作台</h1>
        <p className="login-sub">Codex × Antigravity 手机远程控制</p>

        <button
          type="button"
          className="btn-primary btn-scan"
          onClick={() => setScannerOpen(true)}
        >
          <Camera size={18} /> 扫码连接电脑
        </button>

        <input
          ref={galleryInputRef}
          type="file"
          accept="image/*"
          style={{ display: 'none' }}
          onChange={(e) => void handleGalleryPick(e)}
        />
        <button
          type="button"
          className="btn-secondary btn-gallery-scan"
          disabled={decodingGallery}
          onClick={() => galleryInputRef.current?.click()}
        >
          <ImageIcon size={16} /> {decodingGallery ? '正在识别截图…' : '从相册选二维码截图'}
        </button>

        <div className="login-divider">
          <span>或手动粘贴链接 / 密钥</span>
        </div>

        {(localError || error) && <div className="login-error">{localError || error}</div>}

        <form onSubmit={submit} className="login-form">
          {(nativeMode || serverUrl) && (
            <div className="token-input-wrap">
              <Link2 size={16} />
              <input
                type="url"
                placeholder="电脑公网地址 (如 https://xxx.serveousercontent.com)"
                value={serverUrl}
                onChange={(e) => {
                  const val = e.target.value;
                  if (val.includes('token=')) {
                    applyDecodedOrPasted(val, false);
                  } else {
                    setServerUrlInput(val);
                  }
                }}
              />
            </div>
          )}

          <div className="token-input-wrap">
            <KeyRound size={16} />
            <input
              type="text"
              placeholder="粘贴完整链接（含 ?token=）或访问密钥"
              value={token}
              onChange={(e) => handlePasteLink(e.target.value)}
            />
          </div>

          <button type="submit" className="btn-secondary">
            连接电脑
          </button>
        </form>

        <p className="login-hint">
          只要电脑开着且 <code>启动手机远程桥接.bat</code> 窗口保持运行，二维码与连接地址持续有效；手机息屏后会自动重连，也可以把二维码截图或复制的链接存到手机出门随时复用。
        </p>
      </div>

      <QrScannerModal open={scannerOpen} onClose={() => setScannerOpen(false)} onScan={handleQrScan} />
    </div>
  );
};
