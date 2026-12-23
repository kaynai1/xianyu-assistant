import { Form } from '../../../shared/ui/Form';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { Button } from '../../../shared/ui/Button';
import { InputField } from '../../../shared/ui/InputField';
import { rememberedLoginStore } from '../remembered-login';

export const SUPPRESS_AUTO_LOGIN_KEY = 'fishagent.suppress-auto-login';

export function AdminLoginForm({ busy, onSubmit, onRegister }: { busy: boolean; onSubmit: (input: { email: string; password: string }) => Promise<void>; onRegister?: () => void }) {
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [remember, setRemember] = useState(false);
  const autoLoginAttempted = useRef(false);
  const store = useRef(rememberedLoginStore()).current;

  useEffect(() => {
    if (autoLoginAttempted.current) return;
    autoLoginAttempted.current = true;
    let cancelled = false;
    void store.load().then(async (saved) => {
      if (cancelled || !saved) return;
      setEmail(saved.email);
      setPassword(saved.password);
      setRemember(true);
      // A user who clicked "退出登录" stays on the login page; the saved
      // password is only prefilled. Normal app launches log in automatically.
      let suppress = false;
      try { suppress = window.sessionStorage.getItem(SUPPRESS_AUTO_LOGIN_KEY) === '1'; } catch { /* ignore */ }
      if (suppress) return;
      try { await onSubmit({ email: saved.email, password: saved.password }); } catch { /* AuthGate shows the error toast; the user can edit and retry */ }
    });
    return () => { cancelled = true; };
  }, [onSubmit, store]);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    try {
      const credentials = { email: email.trim(), password };
      await onSubmit(credentials);
      try { window.sessionStorage.removeItem(SUPPRESS_AUTO_LOGIN_KEY); } catch { /* ignore */ }
      if (remember) await store.save(credentials); else await store.clear();
    } catch { /* AuthGate reports the request error through the shared Toast */ }
  }

  function toggleRemember(checked: boolean) {
    setRemember(checked);
    if (!checked) void store.clear();
  }

  return (
    <Form className="auth-form" onSubmit={submit}>
      <div className="auth-form-heading"><p className="eyebrow">咸鱼助手 · Administrator Access</p><h1>登录咸鱼助手</h1><p>请使用项目管理员账号登录，登录后才能访问账号、商品和订单数据。</p></div>
      <InputField label="管理员邮箱" type="email" autoComplete="username" value={email} onChange={(event) => setEmail(event.target.value)} required />
      <InputField label="密码" type="password" autoComplete="current-password" value={password} onChange={(event) => setPassword(event.target.value)} required />
      <label className="auth-remember"><input type="checkbox" checked={remember} onChange={(event) => toggleRemember(event.target.checked)} /><span>记住密码</span><small>本机加密保存，下次打开软件自动登录</small></label>
      <Button variant="primary" className="auth-submit" type="submit" disabled={busy}>{busy ? '登录中…' : '登录'}</Button>{onRegister && <Button variant="ghost" type="button" onClick={onRegister}>没有账号？去注册</Button>}
    </Form>
  );
}
