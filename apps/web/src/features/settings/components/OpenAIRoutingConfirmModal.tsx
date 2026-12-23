import { useEffect, useRef, type KeyboardEvent } from 'react';
import { Button } from '../../../shared/ui/Button';

export interface OpenAIRoutingConfirmModalProps {
  role: 'primary' | 'backup';
  busy?: boolean;
  onCancel: () => void;
  onConfirm: () => void;
}

export function OpenAIRoutingConfirmModal({ role, busy = false, onCancel, onConfirm }: OpenAIRoutingConfirmModalProps) {
  const roleLabel = role === 'primary' ? '主' : '备';
  const dialogRef = useRef<HTMLElement>(null);

  useEffect(() => {
    const previous = document.activeElement;
    dialogRef.current?.querySelector<HTMLElement>('[data-routing-confirm-cancel]')?.focus();
    return () => {
      if (previous instanceof HTMLElement && previous.isConnected) previous.focus();
    };
  }, []);

  function handleKeyDown(event: KeyboardEvent<HTMLElement>) {
    if (event.key === 'Escape' && !busy) {
      event.preventDefault();
      onCancel();
      return;
    }
    if (event.key !== 'Tab') return;
    const controls = [...event.currentTarget.querySelectorAll<HTMLElement>('button:not(:disabled)')];
    const first = controls[0];
    const last = controls[controls.length - 1];
    if (event.shiftKey && document.activeElement === first) {
      event.preventDefault();
      last?.focus();
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault();
      first?.focus();
    }
  }

  return (
    <div
      className="modal-backdrop"
      role="presentation"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget && !busy) onCancel();
      }}
    >
      <section
        ref={dialogRef}
        className="card modal-card settings-editor openai-routing-confirm-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby="openai-routing-confirm-title"
        aria-describedby="openai-routing-confirm-description"
        data-testid="openai-routing-confirm-modal"
        onKeyDown={handleKeyDown}
      >
        <div className="modal-head">
          <div>
            <p className="eyebrow">Provider Routing</p>
            <h2 id="openai-routing-confirm-title">确认切换至{roleLabel} Provider</h2>
            <p id="openai-routing-confirm-description">当前{roleLabel} Provider 处于 OPEN 熔断状态，切换后会快速回退到可用 Provider。</p>
          </div>
          <button
            type="button"
            className="icon-button"
            aria-label="关闭路由切换确认弹窗"
            disabled={busy}
            onClick={onCancel}
          >×</button>
        </div>
        <div className="openai-routing-confirm-note" role="note">
          <strong>熔断保护提示</strong>
          <span>若目标 Provider 尚未恢复健康，请求仍会自动回退，避免影响线上回复。仍要切换吗？</span>
        </div>
        <div className="modal-actions">
          <Button variant="ghost" type="button" data-routing-confirm-cancel disabled={busy} onClick={onCancel}>取消</Button>
          <Button variant="primary" type="button" data-testid="openai-routing-confirm-submit" disabled={busy} onClick={onConfirm}>仍要切换</Button>
        </div>
      </section>
    </div>
  );
}
