import type { ScheduledPublishTask } from '../scheduled-publish';
import { Button } from '../../../shared/ui/Button';
import { useEscapeDismiss } from '../../../shared/ui/useEscapeDismiss';

export function formatScheduledTime(value: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return date.toLocaleString('zh-CN', { hour12: false, month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
}

export function ScheduledTasksDialog({ tasks, accountNames, onClose, onCancel }: {
  tasks: ScheduledPublishTask[];
  accountNames?: Record<string, string>;
  onClose: () => void;
  onCancel: (id: string) => void | Promise<void>;
}) {
  useEscapeDismiss(true, onClose);
  return <div className="products-confirm-backdrop" role="presentation" onMouseDown={(event) => { if (event.target === event.currentTarget) onClose(); }}>
    <div className="products-confirm-dialog scheduled-tasks-dialog" role="dialog" aria-modal="true" aria-label="定时发布任务" data-testid="scheduled-tasks-dialog">
      <div className="scheduled-tasks-head">
        <div><p className="eyebrow">Scheduled Publish</p><h3>定时发布任务</h3></div>
        <button type="button" className="icon-button" aria-label="关闭定时任务" onClick={onClose}>×</button>
      </div>
      <p className="scheduled-tasks-hint">任务保存在本机，到点后自动发布；软件需保持运行（关闭窗口留在托盘也可以）。触发成功后任务会自动移除。</p>
      {tasks.length === 0 && <div className="scheduled-tasks-empty">还没有定时发布任务。在「发布商品」里选择时间后点「定时发布」即可添加。</div>}
      {tasks.length > 0 && <div className="scheduled-tasks-list">
        {tasks.map((task) => {
          const accounts = task.accountIds.map((id) => accountNames?.[id] || id.slice(0, 8)).join('、');
          const failed = task.status === 'failed';
          return <div className={`scheduled-task-item${failed ? ' failed' : ''}`} key={task.id} data-testid={`scheduled-task-${task.id}`}>
            <div className="scheduled-task-main">
              <strong>{task.values.title.trim() || '（未填写标题）'}</strong>
              <span>计划时间：{formatScheduledTime(task.scheduledAt)} · {task.accountIds.length} 个账号（{accounts}）</span>
              <small>{failed ? `上次执行失败：${task.lastError || '未知错误'}` : '等待到点自动发布'}</small>
            </div>
            {!failed && <Button variant="ghost" type="button" className="btn-small" onClick={() => void onCancel(task.id)}>取消任务</Button>}
            {failed && <Button variant="ghost" type="button" className="btn-small" onClick={() => void onCancel(task.id)}>删除记录</Button>}
          </div>;
        })}
      </div>}
      <div className="modal-actions"><Button variant="primary" type="button" onClick={onClose}>关闭</Button></div>
    </div>
  </div>;
}
