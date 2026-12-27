import React, { useEffect, useRef, useState } from 'react';
import jsQR from 'jsqr';
import { Camera, X } from 'lucide-react';

interface QrScannerModalProps {
  open: boolean;
  onClose: () => void;
  onScan: (decodedText: string) => void;
}

export const QrScannerModal: React.FC<QrScannerModalProps> = ({ open, onClose, onScan }) => {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const rafRef = useRef<number | null>(null);
  const lastScanRef = useRef<number>(0);
  const handledRef = useRef<boolean>(false);
  const [error, setError] = useState<string>('');

  const stopCamera = () => {
    if (rafRef.current !== null) {
      cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    }
    if (streamRef.current) {
      for (const track of streamRef.current.getTracks()) {
        try {
          track.stop();
        } catch {
          // ignore
        }
      }
      streamRef.current = null;
    }
  };

  useEffect(() => {
    if (!open) {
      stopCamera();
      return;
    }

    handledRef.current = false;
    setError('');
    let cancelled = false;

    const start = async () => {
      if (!navigator.mediaDevices?.getUserMedia) {
        setError('当前环境不支持调用摄像头，请直接粘贴完整连接地址。');
        return;
      }
      try {
        const stream = await navigator.mediaDevices.getUserMedia({
          video: { facingMode: { ideal: 'environment' } },
          audio: false
        });
        if (cancelled) {
          stream.getTracks().forEach((t) => t.stop());
          return;
        }
        streamRef.current = stream;
        const video = videoRef.current;
        if (!video) return;
        video.srcObject = stream;
        await video.play();

        const scanLoop = (ts: number) => {
          if (cancelled || handledRef.current) return;
          if (ts - lastScanRef.current >= 100) {
            lastScanRef.current = ts;
            const v = videoRef.current;
            const canvas = canvasRef.current;
            if (v && canvas && v.readyState >= 2 && v.videoWidth > 0) {
              const ctx = canvas.getContext('2d', { willReadFrequently: true });
              if (ctx) {
                canvas.width = v.videoWidth;
                canvas.height = v.videoHeight;
                ctx.drawImage(v, 0, 0, canvas.width, canvas.height);
                const imgData = ctx.getImageData(0, 0, canvas.width, canvas.height);
                const code = jsQR(imgData.data, imgData.width, imgData.height, {
                  inversionAttempts: 'attemptBoth'
                });
                if (code?.data) {
                  handledRef.current = true;
                  stopCamera();
                  onScan(code.data);
                  return;
                }
              }
            }
          }
          rafRef.current = requestAnimationFrame(scanLoop);
        };

        rafRef.current = requestAnimationFrame(scanLoop);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (/permission|denied|notallowed/i.test(msg)) {
          setError('未获得摄像头权限，请在系统设置中允许「双模工作台」使用相机，或直接粘贴链接。');
        } else {
          setError(`摄像头启动失败：${msg}`);
        }
      }
    };

    void start();

    return () => {
      cancelled = true;
      stopCamera();
    };
  }, [open, onScan]);

  if (!open) return null;

  return (
    <div className="qr-modal">
      <div className="qr-modal-head">
        <div className="qr-modal-title">
          <Camera size={18} />
          <span>扫描电脑端二维码</span>
        </div>
        <button
          className="icon-btn"
          onClick={() => {
            stopCamera();
            onClose();
          }}
          aria-label="关闭扫码"
        >
          <X size={22} />
        </button>
      </div>

      <div className="qr-modal-body">
        {error ? (
          <div className="qr-error-box">{error}</div>
        ) : (
          <div className="qr-viewport">
            <video ref={videoRef} playsInline muted className="qr-video" />
            <div className="qr-frame" />
          </div>
        )}
        <canvas ref={canvasRef} style={{ display: 'none' }} />
        <p className="qr-tip">对准电脑浏览器弹出的白底二维码，识别后会自动保存并连接。</p>
      </div>
    </div>
  );
};
