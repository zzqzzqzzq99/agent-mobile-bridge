import React, { useState } from 'react';
import { ShieldAlert, Terminal, FileEdit, Check, X } from 'lucide-react';
import type { PendingApproval } from '../types';

interface ApprovalCardProps {
  approval: PendingApproval;
  onResolve: (id: string, decision: 'approve' | 'decline', scope: 'once' | 'session') => Promise<void>;
}

export const ApprovalCard: React.FC<ApprovalCardProps> = ({ approval, onResolve }) => {
  const [busy, setBusy] = useState(false);

  const act = async (decision: 'approve' | 'decline', scope: 'once' | 'session') => {
    setBusy(true);
    try {
      await onResolve(approval.id, decision, scope);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="approval-card">
      <div className="approval-head">
        {approval.kind === 'command' ? (
          <Terminal size={18} />
        ) : approval.kind === 'file_change' ? (
          <FileEdit size={18} />
        ) : (
          <ShieldAlert size={18} />
        )}
        <span>{approval.title}</span>
      </div>
      {approval.reason && <div className="approval-reason">{approval.reason}</div>}
      {approval.command && <pre className="approval-code">{approval.command}</pre>}
      {approval.cwd && <div className="approval-meta">目录：{approval.cwd}</div>}
      {approval.grantRoot && <div className="approval-meta">授权路径：{approval.grantRoot}</div>}
      {approval.description && <pre className="approval-code">{approval.description}</pre>}
      <div className="approval-actions">
        <button className="btn-decline" disabled={busy} onClick={() => act('decline', 'once')}>
          <X size={16} /> 拒绝
        </button>
        <button className="btn-approve" disabled={busy} onClick={() => act('approve', 'once')}>
          <Check size={16} /> 允许一次
        </button>
        {approval.canAcceptForSession && (
          <button className="btn-approve-session" disabled={busy} onClick={() => act('approve', 'session')}>
            本会话允许
          </button>
        )}
      </div>
    </div>
  );
};
