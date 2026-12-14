// index.mjs —— magpie 的 Infinall 供应商插件
//
// 两种凭据、两条通道：
//   ① 浏览器登录（oauth）→ 拿到 refresh_token → **直连 Infinall**，不依赖任何外部服务
//   ② 粘 bridge_key（api）→ 走本地 infinall-bridge（OpenAI 兼容，带 tool-call shim）
//
// 直连这条路处理的是 app.infinall.ai 的三段式协议（逆向结论见 src/infinall-api.mjs 顶部）：
//   refresh_token → accessToken → multipart /chat/api/chat → { run_id } → SSE /runs/<id>/events
//
// 依据官方契约（https://usemagpie.ai/docs/zh/plugins）：
//   铁律 1 —— config.models 不能为空（静态表兜底）
//   铁律 2 —— authorize() 立刻返回：api 型不写 authorize；oauth 型只做「开浏览器等 cookie」，不发业务请求
//   铁律 3 —— refresh 返回合并值：我们的刷新在 loader/请求侧完成，并把轮换后的 refresh_token 写回

import { CODES, OFFICIAL_UA, errorResponse } from "./src/http.mjs"
import { browserCandidates, findBrowser } from "./src/browser-login.mjs"
import { clearCachedToken, grabRefreshToken, readCachedAccess, readCachedToken, writeCachedToken } from "./src/login.mjs"
import { startHeartbeat } from "./src/heartbeat.mjs"
import {
  APP_API,
  COOKIE_NAME,
  LOGIN_URL,
  configureLimit,
  credentialOf,
  exchangeToken,
  failureOfStatus,
  fetchBalance,
  fetchCreditSummary,
  jwtSub,
  readEvents,
  refreshTokenOf,
  splitMessages,
  startRun,
} from "./src/infinall-api.mjs"
import {
  BASE,
  MODELS,
  PROVIDER,
  PROVIDER_NAME,
  SDK,
  accessOf,
  bridgeStatus,
  clientIdOf,
  failureOf,
  parseBridgeKey,
  staticModels,
} from "./src/infinall.mjs"

// 官方 logo：app.infinall.ai/assets/brand/logo-icon.svg 里那张图，转成 256×256 PNG
const ICON = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAQAAAAEACAIAAADTED8xAAAACXBIWXMAAAAAAAAAAQCEeRdzAAAQAElEQVR4nO1dd1xUx/a/e+92FlCiInkqqLGb+HxRiV0xPgEpERVLFLErsRs1pmjssQZi7GAkxBAXLKAYFY2xPbFEDbE8sUURBQsiLttu2d/ncX6Z3AAa2LvsLtz5/gXL3WHuzHzPnDlzioTAwBAxpCJ+dwwMTABMAHEDEwATQNTABMAEEDUwATABRA1MAEwAUQMTABNA1MAEwAQQNTABMAFEDUwATABRAxMAE0DUwATABBA1MAEwAUQNTABMAFEDEwATQNTABMAEEDUwATABRA1MAEwAUQMTABNA1MAEwAQQNTABMAFEDUwATABRAxMAE0DUwATABBA1MAEwAUQNTABMAFEDEwATQNTABMAEEDUwATABRA1MAEwAUQMTABNA1MAEwAQQNTABMAFEDUwATABRAxMAE0DUwATABBA1MAEwAUQNTABMAFEDEwATQNTABMAEEDUwATABRA1MAEyA8kIikcCjFouFqC7ABMAEEDWkIpFVkmLADxaLheM4QsSQSCQkSRIEwXFciSGCz1mWLSHm0ZCW+Lmq7wbVkwAEQcBEorVusVhggmHCpFIp+hlRQlSsQMNC/HXEgBJo9PjjVtXXuogIYLFYWJblC37EBJIkJRJJaQknKiDmk8VAIgCtcv7o8WkAo1Sdhq56EoAgCLlc7uXl1ahRo7p16zZs2NDFxaVGjRouxdDr9YWFhQaD4f79+7m5ubdu3Xr48OGDBw8IMcHDw8PLy6tx48Z169atX7++RqNxd3fXaDRmsxmNz82bN9H4GAwGojqiChOAJEnYrEFcEQTh4uLStm3bzp07d+vWrXHjxq+99lqtWrXKs/sTBHHjxo2LFy8ePnz40qVLWVlZOp2OKgbIP4ZhiKoGlUqFVi1FUTKZrEaNGv/6178CAgLefPPNpk2buru7q9Xql40P7JYcx+n1epPJdPHixV9//fWnn3769ddfnz59yjAM2hnQ80irrEKoegRAKo3FYqEoimXZWrVqtWvX7v333/fz83vttdckEolUKuU4DhTZ0vNa5iQ1KcbAgQOBDEeOHNFqtadPn4alr1QqjUYjUUVAkqRKpSoqKoLnmzVr1rNnz7CwsM6dO3Mcp1ar+SPD/aEZljgCwTMkScpkMoIg3n333Z49e0ZFRTEMc/z4ca1W+/PPP9+7dw+te6lUijTPKoSqRwC0fNVqtZeX1/Dhw4cMGdKkSROGYTiOk8vlsPT501mmyC/NKGTfaNKkSYsWLaKiou7evRsXF5ecnHz9+nWpVFpV9gFY/SqVqkuXLmPHju3Ro0ft2rXNZrNcLucfftg/FitfipeGQqGQyWSFhYUURSkUCpVK1bdv34CAgLy8vH379m3ZsuXcuXNo6EoTyclR9QgAaNOmzYQJE4YPH+7i4kIQhMlkoihKLpcTBMEwjFwu55s7y7kvw65isVgQixo2bPj5559/+OGHWq02Ojr62rVrRFUATdORkZHTpk1r2rSpSqWCMZFK/zfXFEUxDGMymfhGz78FSZJubm4E8b+WTSaTVCplWbZGjRpjx44dOXLkmTNnVq9enZaWxjclQZvOzwdnJwAoOUj6SiSSxo0bz5o1KzIyUiqV6vV6eE6hUKDvAA0oikIzwbdbv+If8X9FKwPmfnQxYmNj165de+3aNeeZVLlcTtM0GHNomiYIIigoaNmyZU2bNpXL5WazGY0bGg1pMeDrHO9FSpMBqZHoMVCH+MNlsVg6d+7cvn378+fPz507NyMjg2EYtO4xAYQSgGVZ2LgpitJoNDNnzpwxY4ZSqYQJAPH2CpSYP4EYP358WFjY2rVrV69ebTabJRIJrDkHwmw2g3RQKpWNGzdet26dn58f9IemaRgl/rVXRceH+7uhA0pIpdIOHTocO3Zs586d8+fPv3r1KkgimqbVajWSU04Ip94BlEolx3Gw1Hr16rV48WJfX1+YEr1er1AoSoht61AeNQDtIbVr1164cGF4ePicOXOOHj1KUZRjD8ckSTIMQ1HUlClTPv30U6VSCZ9zHCeTyZAYRg+XuaDJ8ilCrwDDMCAL+vfv36lTp5iYmFWrVoHYAnXLaa1DTk0AlmVpmlYqlQsWLJg9ezZINZA6arWa4zgYYjv3ymw2t27dOi0tLTo6evbs2Q7c5ZVKpVQqbdSo0Zo1a7p37w6S3mw2Qyc1Go3wlV1OyIvBMIzBYPDy8vriiy98fX0/+uijGzduwIHBaY2kTkoAkiQVCoXBYGjevPn69et79uxZQgetkNwSsg5KKwlwxiAIYtq0aa1atZowYcK9e/eUSqVer7cbE2QyGU3TRqNx/Pjxy5Ytq1mzZonuoU4KGQqyguMGswaD0K9fv7Zt206YMOHgwYNwGiGcEk5KAIlEYjabO3fuvH379tdff51wVvj5+WVmZo4aNSopKUkmk4EptlL/J7hyKBQKhmGio6PHjx+vUCjAxEk4ExiG8fHx2bdv35IlS5YvXw7in29xdhI4HQFAo1AoFD169EhMTHRxcQElEqx4jkKZspBhGJZllUrljh07GjZsuHbt2ko6E/OVB4qiaJpmWXbHjh2hoaFyubyoqMjZVj9RfCzW6XQajWb+/PkeHh7Tp0+Ht3C2mzKnI4BEIqEoasSIEevXr4ePlEql3XTZCgHsiQaDQSaTffHFF7Vq1Zo1a5bN/0sJGy5N0zVq1Ni1a1fPnj1hMbm4uDiPWRYAC12j0UCHJ0+e7O7uPnr0aGdb/U5kBkVCjmXZKVOmrFmzBt3dOOfqRzZylUoFgn/ChAkeHh5jx461+XKESyto1sfHJyEhwdfXl6ZpdCJykiEi/+gGOJZChymKMpvNERERUql0zJgxLMs61XnAWQgAxhyGYcaMGbNmzRr723YqCv6ag581Gk14eHidOnXCw8ONRqOtNF1QndVqtU6ne+ONN9LS0po2beoQ81f5UcIyBhra0KFDCwoK5syZA3ZtuJMmHA2nIABYyiiKCggIWLNmjclkKtNL0WmB1qJGowkKCtq1a1dAQIANfYekUqnZbPby8tJqtU2bNjUYDCqVysk5UHq3ZBgmKioqNzd38eLFIOwIJ4BTEIBhGJlM1rhx4+3bt6tUKo7j4BbTSXb2cgLuJUiS/Pe//52ent67d29btWw2m11dXQ8cOPDWW28VFRWB5lNVVj/xRzQSXFp/9tln169f12q14OTi8MsBxxOAJEnwVv/xxx/d3NyQLuTwjlnxInAPJZfLe/TokZqaGhYWBvcDVswxfAUs6BqNJj09vXnz5uXx/nASkKU8ruFeXyaTxcbGZmVlZWZmqlQqs9ns2BBtxxAAxddBJC7HcYmJiT4+PuDUCZs+UTWB+h8QEBAbGwtnYojdqWhTcLxWq9Xx8fG+vr78P5XwcahC4IoDEr799tuuXbu+ePEChWU6KkjVMesMDnYkSUqlUpIkx4wZ079/f5PJVBVntASQZiKVSocNG5adnf3555/DXl+hhiiKgniuxMTEsLAwWB9VVy4gkCSp0+latGixdOnS2bNn0zRth9vDV8BhghYsZRqNRq1WL1y4EA52RHUBWwypVDp37ty8vLzY2FiTyYT+C7oTLQ30JwjIjIuLGzBgAFhCoc2KEsmpwBVPOoSkRUVF7dy58+zZs461ijqMABKJRKlUFhQUJCYm8l1ZhECv1yuVSoPBgNRNaO3evXvPnj17+PDhs2fPDAaDWq12d3d3cXFp0qRJrVq14DHbKhWwfOHeZ82aNU+ePElKSoJLXNjo+dl40LdQyha6GDExMUOHDoXYLuQEIaRXSMqgOxai+OKloKAgPz8/Nzc3Pz9foVB4eHi8/vrrNWvWVKlUKE0Qx3EMw6hUqoKCgho1alTo//LdUcFOAL/Gx8c3a9YMDoH8S3R75h1yGAFgpfbv379Lly62alShUBiNRogRKywszMjIOHjw4MmTJ7OyssB1rDQD69ev7+fn16tXr759+8pkMtvqYKC0UBS1efPmBw8eHD9+XKPRvMxnDs00/HXFihWjR48mSRJd9ArvG0RWwM+PHz8+derUzz///J///OfmzZsmk8lgMEAfIKRYoVC0atWqTZs2ISEh3bt3l8vlMplMp9O5uroK6QPfeOXp6fnJJ598+umnhOPgMAIYjUaSJD/77DO4MLfhAev27dsJCQmJiYlZWVkwozDoFEXBwQPlwDGZTDdu3MjKytq4cWP9+vUjIiJGjRrVqFEjW/VHIpGArCVJMjk5OTQ09PTp0xqNRqfToQf4DyPLz/Tp06dOnWrzExFcHRw/fvz7778/dOjQ/fv3UcQcAgSF6otxohhxcXHgyDB48ODWrVvbsD8ymWzy5MmbN2/OyclxlGpnVwIgrQAE3siRI9u0aWPDC52nT59+9dVXa9euhaQmkDYCnAhedsyCxziOe/DgwbJly7Zt2zZgwIApU6aUoEHpHBPlAXovlUrl4uISHx/fqVMnlKyBoqgSvZLJZCzLRkZGLlmyBNaryWTiR3sKREZGxooVK1Dwrlwuhw2zqKiodCJEICS4uObm5i5ZsmTNmjURERFz5sxp2LChTfpD07Srq+vKlSvDw8ORo6idPUbtSgB+Dh+VSgW34tZ5MqKlYzQa4dp4x44dkyZNMplMoOpwHIf8Z14xmqg/8ENOTk5MTIxWq42JiYEUKdBDSI9TIqFIRdGkSZOffvqpe/fuBoMBrvlQHkKO4yDzysSJE6Ojo2Hdw0HCCuUH3bzCcYKiqEePHi1duvTrr7/mxwcbiweqqKioTOkLaxGFFFssFoPBsGnTpv37908vBhq38gfXlxnVEBAQ4O3tnZ2dXaEMBlWSALDIXF1dX7x4MWDAAB8fH7lcbjAY+EKuPEPJT+mqVqsLCgrmzp27ceNGV1dXZFN7haXlb1FQUDB06NCMjIxly5ZJpVLIg6BUKvlXNuWccvQ8HPKaN2+ekJAQFhYGLmLwFvCM0WgcMmTI6tWrQWWyruf8vtE0LZVKZTLZ7t27p02blp2dLaRNyR8aWnZ29syZM48dO7Zx48Y6deoI3L1lMpnFYpk5c+aUKVMIR8B+BEDy+MWLFwRBTJ06VS7/XxAd+D5Y3WxeXt7gwYPPnDkjk8kMBgPihhCd0mAwSCSSTZs2nT179rvvvvP29gaRLKSfIO0MBkOfPn2io6OnTJkCPUQpt/r16/fdd9+BxK0ozcqM0FWpVBA0s2DBAlByBOrZEl5KspSUlAsXLqSkpLRt21aIlghnnsjIyJUrV2ZnZ9s/vtR+BEAWBovF0qVLl7fffhuscuAiYnWz/v7+ly5dQhmBbNjboqKi8+fP9+3bNy0trX79+vx+WhErCOvDzc2NpumJEyeaTKYPP/xQJpMZjUaVStWtWzetVgs3g3B0ER6owDDMjBkz1q1bB21qNBp0/BACyR9ng+zs7ICAAK1W261bN4Gqi0qlCg0N/frrr+1/GWxvKxCY50ePHo3cWuAYWiHhBOuJ47guXbpkZmaCvou26dJNWS35SHGx9QAAEABJREFUTCbTlStXAgIC9u/f7+PjY4WQK52RAY6VkyZNys/PX7JkiVQqbdu2rVarhXSOaKsUogWBv/GIESMSExPhV4IgkOnJJqCLNbq8vLywsLATJ060aNECzvTWdVsqlUZERKxfv57jODtn4LMrAeC0pNFo/P394ZPyJ67iA+6Gxo4d+8svv5T+F7btM0mS165dCw8P12q1Pj4+er1eVgzrmkI/kCT50Ucf5eXlnT9/Pikpyc3N7cWLF3CDYTVAT6NpWi6Xh4eHp6Wl2UGjePHixcCBA8+ePSvQg719+/ZvvPEGslxX2x2AZdlu3bq99tpr8Kt1MkOlUsXHx2/bts06J7MKARbQuXPnAgMDT5486eHhIbxNeGW1Wr1p06a8vDxPT88Sye2sA7RgNpuHDx++a9cuMF5V6uAQxUfta9euTZ48ee3atZCrxuq9q1+/fsuXL7dz2KS9dwCLxRIWFgbKNFgqrWgnOzv7o48+guNjZV+gwI4M+8B7772Xnp4O3vn8Z6yYdYgMVKlUnp6eENwIxxgrlmwJv4Y5c+bs2LEDThd28La3FLefkJAQHBwcEhIipKmQkJDVq1fb2RPe3juAWq3u3Lkzime1YvmyLPvBBx/odLrSKdkqY7L5ZpkTJ04MHTp0586dOp0OklKBh4x1Z1YwK6H84wArxCfkTqVpmuO4efPmxcXFIft9OWERMG4gIGianjt3rp+fn5ubG5+QFcI///nPWrVq5ebmVltfIJIk69WrV6dOHesWDdxJXb169fjx4w5JSCiXy1NSUsaOHbt+/XoUxgnrr6KNCd+4wEEa1fOSyWTTpk2LiYmpjIPQywA+qvDX//73v/Hx8RMmTLDuEA+p7Vu3bp2bm0tU1x3AYrH4+vq6urpa5wELY7pmzRq+5mPPMxN4Mn733XdeXl7z58+H6Yd7jApZ7m2imkPaTXRy+OSTT2JiYiAfLWEvWP46+F9++eWwYcNq1qxZog/lHBOpVNq9e/fDhw+XrthQebNs75vgf/3rX3D3YcUikEqlt2/f3r17N79gmz0BN8E0TS9atKhu3bpRUVEQB2zPzvAVDNCdWJZdtWrV0qVLkauf/QeHLMadO3cyMjICAgI4jqvoDg9L/M0337Rz5+19BmjXrp0QQ0F6evrz589hjOwfT42qYhEE8cEHH2g0miFDhlgRqCXExg+vDIcok8kkl8uXL18+b9486BU/7MaesBSXUZNKpVqttk+fPlZIN+h/hw4dSiTTrVZnAKjTZvX0GwyG/fv328H0WU5ERkZ6eXn17t3bnpsASgkB56ivvvpq0aJF/AcctTcSxXsRSKiaNWtWlAPQbQjHefz4sd26blcCuLm5eXl5IQGGPi/nYDEMc/78eX5CJccm1bBYLP37909PT2/Xrp3d/ikMHU3TCoVi69atM2bMkMvlTiIRCIJ4WAwrQvzgIlmlUnl5eQEB7FOa264EUKvVEE0HiYAq+vWbN29CNV8niYtVKpUvXrwYPHhwZmamWq22T6/Ak0KhUCQnJ4NHCbIoOHxYLMXa4JkzZ5o1a2ZFZyC7uk2uGp2UAD4+PmWWNipTKSpR7JEkyYsXLwJtnCRrEBijsrOz27Vrd/z4cbjQtTn4xbYg7xDDMElJScOGDSOcDyzL/vLLLyNHjrSuAYZhateuXc1DIst/COb7/XMc9+jRIyvMC5UEJOFYlr1//35gYODhw4fd3d1tHscI1e9IkjQajVKpVC6X7927NzIysoSIdbj4J/5w9RXidYfy4NtH/3GAK4SQr//+++8sy1qhO9mhlkdmZubw4cP37dtXGf8LXhm8zfbv3z9ixAjnUfr5gAvpZ8+eWWfog2sWO8+vvUMihVxq5OXl2bDkow0BKll6enpERMS3335r8/ZpmgbRmJGRMWjQIKPRCGvF4Yk1SwN2ACt6xTAMBEJA9EL1jAm2wukffYUkyYKCAvjZ2WYdOmk2mxMSEjw8PFavXm0ymWxY1wMCUM6ePdu7d2+kYDihIOD+OK4IUVOr80UYuta2bouE8XXCiee/3ebNm93d3RcsWGBDt16pVHr27NnAwEDbBrXYHDYsiUDYC867A1RRoPRStpJker3+6tWrffv2zc/P5+eVwbAJqlIS5hJJBZ0TU6dOXbhwocCYRgS9Xn///v333nvv2bNnjk0jXl3h1ASoKsmiId+Ri4vLwIEDo6OjbZLGEGLwc3Nz+/bt+/TpUxD8ryC/k8uFvwVsmHCyr7bxANV1BwDB3LNnz2+++cZWjcrl8ry8vJCQkNu3b2PBL9IdoKrAYrH4+/vv3bvXVpoPJK/t1avXlStX+LlEMcRLAHQr7IQ7QI8ePXbu3MnP0ygcoaGhV65csXk6E4yqSgAnhMVicXd3b9Wq1dGjR6F7Alc/pOEvKCgYNWrU6dOnnfCVqx8wAawkAETGeHp6pqSk2KpZuD+KiIg4cOBAZfQZozQwAawkAEVR3t7eR48erVWrlg2bjYiIOHjwoEqlggJhGJUNTAArCeDp6XnkyJHXX3/dhtXNIiIifvjhB0hEXvlvgPE/YAJUjADgluPu7p6amurj41O6zoUV6UAgIUJUVNT27dv/1mXQCW0AVRqYABUgACw+V1fXffv2vf322/ChFcl9S7c5bdq0DRs2VJWLv+oETIAKEABWf2JiIr9stUCfH4qi5s2bFxMTo1KpHJXTQczABKgAAdRq9d69e7t3715QUKBWq1HVPSE3tV9++eWiRYugUBfeAewPTIC/J4BSqYQi1VqttlOnTgRB1KhRA13MWbf64Vvr16+fMWMGFOrC+r1DgAnw9wSAmKzdu3f/+9//RgF7QgQ/5JDasmXLrFmznOHtxAxMgL8ngNlsjo+PDwoKQhngBHqnWSyW7du3jxs3ztnim0UITIC/J8C6desiIiJQwlfhvpkpKSmRkZEoByCGA4EJ8FICgIF/8eLFEyZMKFHLFVChM6vJZAJn98OHD4eHh1ttRCrtKw8O9BzHqdXqDh06NGrUiCTJ58+fnzx58vHjxxCwL5fLwdHob9u3iOyeARPgpQSwWCwDBw78+OOPX7x4wfdys077B/4cPnx46NChtuoiREhCP0NDQ/39/d3d3SGKEraXPXv2xMTEnD9/HpXksdW/rjbABHgpAerVq/f1118bDAawePL/ZJ298tKlSwMGDEDZrYWDZdmuXbsuWbKka9euqDWo4GQ2m0mSHDZsWGBgYFRU1I4dO6AEE0YJYAKUQQC1Wm0ymZYuXerh4WGrxZqZmRkYGFhUVATJPW3S5qZNm8aNGweHE7PZTBUD/iSXy81mM8uyHh4e33//vcFgSE1NdYbscc4GTIAyCGAymbp27RoeHg5VrJHyYJ3g1+v1t27dCggIePjwYWk3z/IsSr5eLpFIFAqFt7f3li1bQPCDKQkpOajeML+s9/r16y9dupSdnV15g1ZFgQlQBgFYlv38889JkrSJm+fz589DQ0MfPHigVCqFHDEpipLL5QaDoWPHjvv27St/8A3Hcf/4xz8mT548e/Zsq/97dQUmQBkEeOutt7p3786yrNUFDxGePHnSs2fPe/fuqVQqKKMixCRlMpkGDx4M9d/LH38ML+Lv748JUBqYAGUQYOLEibDmSrg6VxQ6nc7Pz+/GjRsguZHJ0gpro1wuN5lMQUFBsPrLqY/BM5CrsEmTJtABYI7YzJ0vAyZASQK4uLj4+/szDCORSCiKskLvLyoqUigUOp0uNDT08uXLKLstCqSskPkfUsaazWY/P79t27a9LPbgFf2EepImk6lBgwY5OTlAAHwHB8AE+JMAYOBv0KBB7dq1hWg+KpWKpunBgwefOHECBC0qIlZROwwQhmVZX19frVYLZv6KAhQ5lmWLioqw4C8BTIC/EIAkyRYtWri4uMAnJWqZlQdQzGLw4MFHjhxBzwuxP1IU1apVq3379rm7uxuNRqVSWdEWoJj23bt3CwsLYQPB4h8BE+Ava1QmkzVo0ABVpbfOWW3o0KF79uyB2nUg+63T+0H8v/baa+np6R4eHiRJqtXqip5JIMUiy7IXL16EamJQVQDfCQAwAf4kAMdxcO8Lh04Q/+WM92VZlqIomqYHDRoEdWLA98bqQudQK6VBgwb79u3jl82q6JkEXQskJyejvQiv/j/Hxxk64QxARbAzMzPBcQ2ubMuz4EwmE8dxCoVi0qRJ+/btg6tZgY43LMvWrFlz3759YL0RWLnxwYMHhw8fdoZxdjZgAvw/QFEhSfLs2bNQqAfKEJXnuwqFwmw2jxo1Kj4+Hn0oUM3w9PTcs2ePwNWPkm1t27ZNr9djwV8amAB/0QckEsnjx49TU1PDwsI4jqNpujyHzoKCghEjRqSmpoLDMxwxBa42rVb7zjvvCH+/oqIijuOWLVuGXUHLBCbAnwo6nA4pivrwww/9/Pxq1KgB9hP4K1ziwq8Mw4C1R6FQnDhxYvTo0Tdu3ICvCxH88EWKonbt2tWlSxd+jeTyNwLByiD4oWrBkCFDwHxkNBodPdhOB0yA/weKcCdJ8vfffx82bBi4EIMfAbo8kkqlkAhIpVJdvXp11apVqCYAFAkVIvilUqnZbD506FCvXr2ECGzUB4vFkpSUtGPHDpIkcc6VMoEJUAYHJBLJwYMHu3TpsnDhwj59+kAsCxg0SZLMzc3NzMz85ptv0tPTnz59KpfLGYZB6bGE7ABQZ7JXr15lBqCVE2iPkkqlOTk5U6ZMAWssNv6UCUyAPwmATq4kSTIMk5mZGRIS0rx58/bt28Nh9MmTJ7du3bpy5cqDBw/gogCqZEskEpD9AvX+tWvXDhs2jGXZigav8NUedIlhNpsHDRqUm5srlUrBs8MJ6wo7HJgAfyEAcACEPZDhejFKPwqLnm9Zt25tgTZlMBhWrFgxadIkZLepaCPov8ONBMdxU6dO/eWXX+BQjlf/y4AJUAYBrBPk1n0LHEWXLFkiJEcQcAbUHvh53rx5sbGx/IMElv1lAhOgJAHsDLPZPHv27FmzZplMJqv1fgCoOlKpNDo6evHixXAHjG3/fzNoDu+ByDFu3Ljly5cbDAYrNB8+YOlLpdKYmJjp06cjoyd2+3k1MAEcQADwO1KpVO+///6mTZvAg9q6tqC8ANTQlkqlcXFx06ZNg3J9ZV50OP7lnQyYAA4gANj7e/fuvWXLFuHNodCFpKSkMWPGOP71qhQwARxAALPZHBISsnv3boHllVDIsk6nO3bs2JAhQ+AY4Pg3rDrABHAAATp27JiYmAgOp0IaAt1Gp9NdvHgxPDwch7lYAUwA+xHAYrFoNJqWLVv+5z//gU+EBF5yHGc2my0Wy7Vr14KDg/V6ve16KiJgAtiJACCt69SpA+EyNoGLi8v169cDAwOfP3/u6PerqsAEsBMBJBJJgwYNjh8/zg/vshpg+bl+/Xrv3r3x6hcCTIBKJADfBl+nTp2jR4/+4x//EJ5sC/Ds2bOgoKD8/HwwgOKzr3XABCiDAE9PqpkAABAASURBVCVycVrdkEQiUSqVBoOhVq1aKSkpDRs2hEwTQggA/IGUW7du3arQd7E3RGlgApRBAFuBJEmDwSCTyZKTk6GyKsuyEGhvdUFIuEPo16/fb7/9hi+2hAMToBIJAL5oO3bs6N69O6x+kMFCyqFCirgzZ87YtKfiBSaAjQnA1/stFsu2bduCg4Mhr61UKrU6ZgCcnAmCGDJkyNmzZ7HstxUwAWxMAMiuBemoEhISQkNDQWlRKBSopJcVbYJf58iRI3fv3g2flGjnZc1ivf/VwASwPQFompbL5cuXLw8NDQVPB+HpqGQy2fTp07/99lss+20LTADbE4AkyTlz5kRFRUFko5AjL9/yAzkbMaowAfjKcTWeyE8++WT+/PngqgA51gWKbcjSNX369KdPny5dupRwVliq4LTalQBCHNNJktRoNEKibysPEJAukUgYhhk5cuRnn31mMpmQm6fwHQBFKi9YsODBgwfx8fHOXOTCw8OjRE6XCr2+QAdBpyYAjAukXbDi656enoSzAmpYREZGbt68mSRJkNkCg7wQ+JGNW7ZsycrKOnXqlBOGO1r+8HeyIgwNfYXv1WcHhtuVAGazmeM4q5eFt7e3E4p/kHDg4r9x40a46DWbzajIgHDxz98zSZI8ePDg22+/fePGDefcCX18fKxgJsdxkIassLDQnr22KwEYhhEyZ3Xq1HHO2j4cx3Xr1i0hIQGl0EKr3+aAGJq0tDQ/Pz9U9tR5An9JkrRuowaxaLFYUBlZ+9DbrgTIz883Go3WLQ6O49q2bUs4DWB6XFxc9Hp9x44dd+7cidLo2krzKVG7ib+fNG7cODk5uU+fPs+ePVOr1Xq93lb+S8IBTh8VBQyaVCp9+vQpYUfYlQCPHj0C+W3FuZDjuJYtW9auXTs3N5dwAkilUovFUlRU1KZNm71797q6ujIMw7KsTUoLvwLIka59+/YJCQlBQUFOFQpTv379hg0b8hlbTqAj0+PHj+1pJ7QrAQoLC+/cufPmm29a8XpQMMLPz++HH35wkkzfEomkWbNmaWlpbm5uDMOo1erK80lG8gJkB4yAv7//xo0bo6KinGRACIIICQmxztcVCPD48eNHjx5V53uArKysNm3aWPFdSEceEBCQnJwMta5Qmw45CzIM4+npmZaWVrt2baTz2MTR/9WA1Q81txmGGT9+/NOnTz/99FMnORD369dPp9OpVKqKqmEkSdI0nZubazKZ7PkudiUA1CqE4ll8Rbk86hBcArz33nsffvhhfn4+5OWE9E/2UXmRIyekztVoNOnp6Q0bNjQYDHK53CamngpxQCaTKRQKvV7/0UcfZWdnQyJE2Ar4Z+JKHRxL8ZhQFAXyu3Hjxr6+vgqFovzFdfhNyWSyy5cvo8SsRLW0Ap07d87qCuwcx6nV6sGDB8fExMAn9q/4IJFIFAqFUqn88ccfmzVrptfrgZn2B6IBx3Hr1q17+PBhSkoKXEHwd8jKg4RX/RLSME6bNg1Wv3X5fc1m8+XLl+28ldlbBcrIyCgsLHRzc7Pi6xD7N27cuLi4OJ1OB97FdgsFROVbioqK9u7d27FjR47jHLX60WHAZDLBHdz27duDg4OPHj0Kvqh26IDlj5UKeekaNWoUGRkpMHjo2LFjdjbp2pUAUqk0Nzc3JycHtm8rWmAYpmXLllOnTl25cqXZbLan4gHF8CQSSVJSUlBQEMMwMpkM9B+b2z3LDzA6QTWA5OTkTp06Xb9+XSaTCaxVU9HLL4qivvjiC5VKpdPprBMKcJmYmZlJVG9vUJqmDx06NGHCBCuIDo5lBEHMmTMnNTX16tWroC9WWmdLGuOMRmNsbGxwcDCqIG+d0RMKWPB/MJlMMpms/Hwu/aTFYvHw8Dhw4ECXLl0ePnwIz5S4NKyksZLJZP7+/gMHDkRHNSvM3CRJnj59uqioyM6+knYlAMQEHjx4cOrUqVZc6KL5c3V1jY6O7tWrF7jcVEJP//yPIOEgi/9XX30VEREhfI8GYxGEDaCk/gJ3M4VCYTKZGjRokJaW1qVLF51OZ58dQFIc+L9mzRr+h9a9y8GDB+2f4cIB7tBHjx69ceNGo0aNKvp9/rD6+fmtWrVKSFGJ8kMikRgMhmXLlk2ePBlVHxLSIJj8KIpKS0u7e/duVFQU1JsR6AipUCg4jmvTps2BAweCg4MLCgrAPkNUJiQSyZ49eyDhhRA8fvwYBbvZE/YmgEwmY1k2KSlpzpw5QpoyGAwzZ8588ODBl19+SVQmwNFg3rx5s2fPpmkaCFDRGl4lAI2kpaWFhYWZzWZPT8/+/fvzn7FChaCLoVarCYLo3LlzcnJyWFiYHXJmbd26tXv37sKTHR0/fjwvL4+iKDsnOLK3OzT4zcfHx3/88cd8JbiiAOV79erVJpNp48aNLMvCSpXJZKhwndX9VCgUyMCq1+s/+eQT2GpkxbD63eGGCOpJZmZmjhgxArKkDBkyJCkpKTQ0FJ60rkSkTCZDxmWSJP38/FJTU4cNG5aTk2MTwyhV3DhSUUA5jI2NHTFihPAkpyaTKTY2Fq41CPvC3gQAlfr333/fu3dvcHCw8A3666+/9vb2nj17NowdlPKVy+VwU2YdgD8KhYKiqLVr144cORJaFvLiHMe5ublBr3JycgIDAwsLC9E5dciQIT/++GOXLl2Afih2AlDR3QBsA926dTtx4sSgQYPOnj0LaxQWrpDzm7TYA0oikbi7u2/durVfv36EMED2gAcPHpw7d46mafvfZ9vbCoRq1i5fvrxPnz42cR2bNGlSixYtPvjgg8ePHxuNRqjaK6RBuOtt1qzZunXrOnTogD63OrYL3R+TJPn06dPevXvn5OSAEQlUf4PB0Lt37wMHDvTo0QNM+0JkKry+wWDw9vY+duzYokWLwGpsdYNEcZsymQzu3bt3775x48ZmzZoJrG8ABlyCIFasWJGfnw+WADv7NTkgKB44cOrUqUuXLrVu3VoulwtUH1UqVZ8+fU6dOjVr1qyUlBSDwSAwWsrd3X3atGlz5sxBp1KbHCUhHigwMPDu3bsuLi5FRUUGgwH6CfR4//33jxw50rJlSyHbF3Isg7WlUCgWL14cGhq6ZMmSlJQUq01YTDFq1qz58ccfT58+naIo4asfFODbt2/HxcXBbZr9HbkdkxUCdrrp06f/9NNPcIsu0Agok8nq1asXHx9/4cKFtWvXarVaUANQECYcvsFHBVXV1Wg0DMPwva88PT0HDhw4Y8YMT09PuE4CaQoqb0U7iQo/wkyr1ep333330qVLLMuCwRttidCB/Pz8Xr16Xbx40c3NzQqLEHQPDlolvK3at2+/Z8+eY8eOrV+//tChQwUFBXx/G0nxBQuIIegMHxDCWrNmzaioqJEjR/r4+MC3hO/eQNGVK1c6sIyxw9KiqFSqCxcu7N27d8CAAbaKHJfL5R06dNi+ffv8+fPj4uK2b9+em5sLMwoKAJ8SUFsF5p4kyV69egUHB/fr169WrVogikr4tFghnJA2DzM9aNCgI0eOlG4HST6SJPPy8rp165aRkQHhNQaDoaLxQzCMZQ5m92Lcvn17586dWq322rVrsAWxLAsCnt8IsMjd3b1Tp07vvvvu0KFDNRoN0tkIG+Hy5cubNm1CKgBsUNX2IowPhmFomp49e3ZwcDAYsAW2iBwhOY7z9vZetmzZwoULf/vtt5MnT168ePH+/fs5OTk6nQ6y1SoUCrlc3qxZsxYtWnTu3Llly5ZNmzaFdpBhCo7swi9Q4UwyefJkrVYLS+dlGg6Ynm7cuNGnT58jR47AgiNsB9iRGjVqNHXq1FmzZt25c+fKlSuXL1++cOGCTqfLz88vKiqSSqWenp7e3t6enp4dO3b85z//6eXlhV7EaqtdmTCbzRMnTgQVgHAQHLYDgH//nTt35s+fD7luhG8CoPZQFAWiV6FQtGvX7q233kJz9uLFC5qmFQpFCbHKcRzSaFHMGvxJyOqH5UJR1IIFCzZs2ACr/9XHCTCSnj9/fsCAAcnJyTZ0tkOqEZgyOY5rWIygoCD0ANoey8zcYfNoh+Tk5JMnT4JDKyHCzHDw2suXLw8ODvb19RWeSqTMrZkvsVxdXcv8IkmSSNbCD0KoiIK24F2WLl26aNGilzmuliAYokd6evrEiRO3bt2KAu0pihJYTR5W8MtejSwGUfkAJSonJ2fhwoWv2A9FlBpx7Nixv/76q0Bxa2fP0JeBv49JJJLo6OjFixdbF/+QlJREUdS3336LuCRk9TvJ+LB/nPgnTZp0/fp1h3fIKQhw69atDz74YPPmzfyEalUUsM5MJpNEIvnhhx9mzJihVCqtuN4Hh4vvv/++bt26K1asAF8DdNFbRQeHKN7K5HL54sWL9+zZ4/jeOPAQzAfDMLGxsT179hwyZAhRxYHU6P37948ePRrIwDc9lRNQAlUmk61cuVKj0cybN690aDxRBUGS5LFjx+bPn084B5xiBwAXqFGjRtWuXbtr165gg0NWbXjGmeeb4zjw6oGTPcdxp0+fRpWrS5uSXsaEEp+DaVIikcyfPx/M8BADCc5Ctiq2Z09wHHfnzp0BAwbwc1s4Fk4xgmAoNJvN4eHhGRkZkFimhD+MMwNWv9lspmlaqVReuXIFgmZsFZkuk8mmTJni6uo6cOBAmUxm27S79gHYlB89ehQcHPzkyRPhLuXVigAwxzRNG43GHj16HDlypEWLFjqdDpx7nR+w+kFrz8jICAwMtG20Pk3TGo1m5MiRNE2PHTsWLLZV6LxEF1+oP3/+fNCgQdevX7db2H6VIQDKCAlXoX369ElLS2vZsiVRRQC++HK5/MSJEyEhITqdzubpy2HFjBs3Ljs7G6yHfGuBk28FVPHqHzx4cEZGBgTBAYGdYYd3CgKUmOb79++HhoYmJib6+vpWCU3XYrG4uLikpaWFhITwJ9WGrl1IZC5atOjx48cbNmxALgngZEo4GVjexcXDhw/Dw8PPnz9vsVjA6o8y4DoczkUAgMViuXfvXq9evRITE/38/JyQAKDRQhwjeFXExcWNGzfODiKNoqjY2Ni7d+9u3bq1bt260BMnJABVfKhTKBRZWVkBAQEPHz6EbHaEk8EZCQB340VFRSEhIUuWLIHgSQemHnkZWJZVKBRms3nGjBnr1q2zTw8h1ufHH3/s3LlzQkKCr6+vnUuqlBPg4bd///7hw4c/f/7cCZPaOy8BQJ+GaKl58+adP38+ISGh8jLuWwHoG8dx165dmz59+sGDB+VyOYr1qVSA6lyjRo3bt2/36NFjw4YNgwcPViqVziYgWJZduHDh4sWLkXORk2QvdXYCgN4MmiLs7KmpqY0bN962bVu3bt3UajXfW9P+W79er1cqlXBT8eWXX37xxReQz75SzRr8swRIVsj4QNP0uHHj9u7dGx0dXa9ePXTstroIlRXQ6/XIWId+zsrKGj9+/KlTp+Bz51z6TkoAPmCyJRLJkydPAgMDR48evWh31ZLjAAAFgUlEQVTRIrVajfzbbOudWx5ADvTLly9Pnz79559/tr8dA5UcRvHpKSkpBw8e3LBhw/Dhw+2cVYHjOL57EsxFdHQ0lAmEalFOqPdXGQKA8EBBEtu2bUtNTZ07d25kZKRGo7H/4ZhhmNzc3Ojo6E2bNoEdQyaTCaz7JASIfmazedy4cZs3b16wYEHv3r0h9s0OShHJc82wWCypqakrVqw4c+YMUBQi6AnnhrMToMRMFxYWzpw5c8OGDR9//PHQoUPtLP4XLVr0zTff5OXloYx0AtNPCAesclh/p0+fDgoKCgwMXLRoUYsWLazjAFdBxRKeP3To0FdffXXgwAFkkuI4zsllf1UiAOz74BtDUdTNmzfHjBmzatWqgQMHjhgxwtvbG54zGAyQZtBq3yF0igVdAlzks7KyNm/evHXrVpRnCuUXMZlMJXR0vsyrVPmHjpUgHSDcmabplJSUPXv2+Pv7Dxs2bODAgUhGIPcbtEDZYs9kFP6CnHMgrog/gEAw0EjRxgv6p1arjYuLO3z4MJL3znC9Vd0IgKYcVhW411++fPnq1avLly8PCgoaNGhQ7969UXw9kotgq+F71/EntUQMFAoPB0tLQUHBiRMntFptSkoKTdMvK/rg2Ip0aLUhXREyABwqxueffz6wGK1atUI6OrAXHiN44wADyx8flAsIXhwOHrCxnDt3Ljk5edeuXffu3QMDAGiDRFVDVSIAAsw0iByTyaQtRqNGjbp27frOO+/4+/vXq1cPNgF+XpPSqaT5pwiYV6hi9uuvv+7evfv06dOg7TAMo1QqUUC9k6DM7QVoAIm9lErlzZs3ly1btnz58qZNm77//vvvvPNO8+bNYXBg0ZN/ANEA1jpN0xCFA9sCOPM8e/bsl19+OXv2bEpKyqVLl/iJbCF9KlEFUfUIgMQ2ktywX98uRkJCAkVRb7zxBsS5v/32202aNHn99ddVxSixaFiWffTo0Z07dx49evTbb79dunTpwoULjx49MhqNsBQg3SIk7XFOj4MyodFoIPxfqVSCzM7Kyvrss88oiqpZs2br1q1bFeONN95o0qQJQRA1atRQqVSQmoBlWZPJpNfrzWZzQUHB3bt3f/vtt9u3b58/fz4nJwdsvnDs4W8XELrg2OOQWAjAB1rQoJ6Cngr3U//973/RkwqFQq1Wu7m5ubi48LfpZ8+e6XS60vko0cUNSDV+7S2iKkCn08FbwBEFvRHHcU+ePPm5GGgztFgsQAMARVFGo1Gn04EdE2q/ljnmJT6viqvfWSLCKoRX3CmWqY5bLBaj0Wg2mwsLC+G78HWU+4mopih9HEdHHf6HRHEiFv4Ylqi5jT6plmNV9QhQUZAkCbOOwrFFi9KvL/kr4MMSPh1OdfKxOao/AfgHBn5eRAy03PlZwMSGKkkA6yyP1i19x1o5KxuWUrrNy+40qiuqJAEqBKf1Q3ROWESw6MVFAAyMVwATABNA1BAFAaq3Ho8hBKIgAAbGy4AJgAkgamACYAKIGk5HALGZ4TAcC6cjAAaGPYEJgAkgamACYAKIGpgAmACiBiYAJoCogQmACSBqYAJgAogamACYAKIGJgAmgKiBCYAJIGpgAmACiBqYAJgAogYmACaAqIEJgAkgamACYAKIGpgAmACiBiYAJoCogQmACSBqYAJgAogamACYAKIGJgAmgKiBCYAJIGpgAmACiBqYAJgAogYmACaAqIEJgAkgamACYAKIGpgAmACiBiYAJoCogQmACSBqYAJgAogamACYAKIGJgAmgKiBCYAJIGpgAmACiBqYAJgAogYmACaAqIEJgAkgamACYAKIGpgAmACiBiYAJoCogQmACSBqYAJgAogamACYAKIGJgAmgKiBCYAJIGpgAmCIGv8HLM3tP1sDho4AAAAASUVORK5CYII="

/** accessToken 缓存：key 是 refresh_token 本身（轮换后换 key）。可重建，不是账号状态。 */
const tokenCache = new Map()

/**
 * 单飞：同一个 refresh_token 同时只换一次。
 * refresh_token 每次刷新都轮换，并发两次 = 第二次拿旧 token 打 → 服务端判 reuse → 整族 REVOKED。
 */
const inflightExchanges = new Map()
function exchangeOnce(refreshToken) {
  const key = String(refreshToken)
  const running = inflightExchanges.get(key)
  if (running) return running
  const pending = exchangeToken(key)
    .then((r) => {
      const next = r.rotatedRefresh || key
      tokenCache.delete(key)
      tokenCache.set(next, { access: r.access, expiresAt: r.expiresAt })
      writeCachedToken(next, { access: r.access, expiresAt: r.expiresAt, source: "exchange" })
      return r
    })
    .finally(() => inflightExchanges.delete(key))
  inflightExchanges.set(key, pending)
  return pending
}

/**
 * 凭据是否真的死了 —— 只有这些情况才清缓存。
 * 429 / 网络抖动 / CloudFront 403 都要保留 token，一次限流就丢账号是 0.1.1 之前的老毛病。
 */
function isCredentialDead(err) {
  if (!err) return false
  if (Number(err.status) === 401) return true
  const text = [err.code, err.message, typeof err.body === "string" ? err.body : JSON.stringify(err.body ?? "")]
    .filter(Boolean)
    .join(" ")
    .toUpperCase()
  return text.includes("REFRESH_TOKEN_REVOKED") || text.includes("INVALID_GRANT")
}

// 全局只留一份心跳。不能按 refresh_token 建 Map：token 每次刷新都轮换，
// loader 下次拿着新 token 进来又会起一份，两份心跳互刷 = 判 reuse = 整族吊销。
let activeHeartbeat = null

/**
 * 心跳的一拍。
 *
 * 关键：token 源必须是**磁盘缓存里的最新值**，不是闭包里的旧 token。
 * 所有刷新路径（ensureAccess / authorize / 心跳自己）都写盘，缓存是唯一的真相源。
 * 拿旧 token 去刷会触发服务端 reuse 检测 → REFRESH_TOKEN_REVOKED → 整族吊销。
 *
 * 抽成导出函数便于单测：注入 currentTokenOf / refresh 即可，不碰真实凭据文件。
 */
async function heartbeatBeat({
  ctx,
  auth,
  refreshToken,
  currentTokenOf = readCachedToken,
  refresh = exchangeOnce,
} = {}) {
  const current = currentTokenOf() || refreshToken
  if (!current) return null
  const t = await refresh(current) // 走 exchangeOnce 单飞，和真实请求共用，杜绝并发重复刷新
  const next = t.rotatedRefresh || current
  if (next !== current) {
    // 轮换后同步回宿主：否则 magpie 下次仍拿旧 token，一样判 reuse
    try {
      await ctx?.client?.auth?.set?.({
        path: { id: PROVIDER },
        body: { ...(auth || {}), type: "oauth", access: credentialOf(next) },
      })
    } catch {}
  }
  return { current, next, access: t.access, expiresAt: t.expiresAt }
}

/**
 * 按插件选项配限速，并按需起保活心跳。
 *
 * `safe-mode`（默认开）= 10 次/分 + 400ms 抖动；关掉放开到上游上限 30 次/分、无抖动。
 * `heartbeat`（默认开）= 每 10 分钟刷一次 token，避免长时间不聊天导致会话过期。
 */
function applyGuardrails({ ctx, auth, refreshToken }) {
  const option = (key) => {
    try {
      return ctx?.magpie?.option?.(PROVIDER, key)
    } catch {
      return undefined
    }
  }
  const safe = option("safe-mode") !== false
  configureLimit({ perMinute: safe ? 10 : 30, jitterMs: safe ? 400 : 0 })

  // 默认开：只有显式写 false 才关（宿主可能没注入 default，用 !== false 更稳）
  if (!refreshToken || option("heartbeat") === false) return
  if (activeHeartbeat?.running) return

  const hb = startHeartbeat({
    intervalMs: 10 * 60_000,
    onError: (e) => {
      // 凭据整族吊销：立刻停心跳并清缓存，别每 10 分钟拿死 token 打 401
      // 网络抖动 / 429 不是凭据死亡，保留 token 下一拍再试
      if (!isCredentialDead(e)) return
      hb.stop()
      activeHeartbeat = null
      clearCachedToken()
      tokenCache.clear()
    },
    beat: () => heartbeatBeat({ ctx, auth, refreshToken }),
  })
  activeHeartbeat = hb
}

/**
 * 换 accessToken（带缓存 + 轮换写回）。
 * @returns {Promise<string>}
 */
async function ensureAccess(refreshToken, { ctx, auth, force = false } = {}) {
  if (!refreshToken) throw Object.assign(new Error("没有 refresh_token"), { status: 401 })

  // ① 进程内缓存
  const hit = tokenCache.get(refreshToken)
  if (!force && hit && hit.expiresAt - Date.now() > 120_000) return hit.access

  // ② 磁盘缓存（跨进程）—— 没这一层，每次 provider test 都 refresh 一次，几分钟就 429
  if (!force) {
    const disk = readCachedAccess(refreshToken)
    if (disk && disk.expiresAt - Date.now() > 120_000) {
      tokenCache.set(refreshToken, disk)
      return disk.access
    }
  }

  const r = await exchangeOnce(refreshToken)

  // ⚠ refresh_token 每次刷新都轮换，不写回就是丢账号
  if (r.rotatedRefresh) {
    tokenCache.delete(refreshToken)
    tokenCache.set(r.rotatedRefresh, { access: r.access, expiresAt: r.expiresAt })
    try {
      await ctx?.client?.auth?.set?.({
        path: { id: PROVIDER },
        body: { ...(auth || {}), type: "oauth", access: credentialOf(r.rotatedRefresh) },
      })
    } catch {}
    writeCachedToken(r.rotatedRefresh, { access: r.access, expiresAt: r.expiresAt })
  } else {
    writeCachedToken(refreshToken, { access: r.access, expiresAt: r.expiresAt })
  }
  return r.access
}

/** 把一段文本包成 OpenAI 的非流式回复。 */
function openAiReply({ model, routed, text, promptTokens = 0, credits = 0 }) {
  return {
    id: `chatcmpl-${crypto.randomUUID().replace(/-/g, "").slice(0, 24)}`,
    object: "chat.completion",
    created: Math.floor(Date.now() / 1000),
    model: routed || model,
    choices: [{ index: 0, message: { role: "assistant", content: text }, finish_reason: "stop" }],
    usage: {
      prompt_tokens: promptTokens,
      completion_tokens: Math.max(1, Math.ceil(text.length / 4)),
      total_tokens: promptTokens + Math.max(1, Math.ceil(text.length / 4)),
      // 上游自己的账（credits 事件），非 OpenAI 字段，magpie 会忽略
      ...(credits ? { credits } : {}),
    },
  }
}

/** 转发宿主请求时补上官方 UA（不写就会把 `magpie/<version>` 透传给上游）。 */
function withUa(init = {}) {
  const headers = new Headers(init?.headers || {})
  if (!headers.has("user-agent")) headers.set("user-agent", OFFICIAL_UA)
  return { ...init, headers }
}

/**
 * 登录成功后交给宿主的凭据。
 * uid 优先用 accessToken 里的 `sub`（账号级稳定 id）—— refresh_token 会轮换，拿它当身份会一直变号。
 */
function oauthResult(t, refreshToken, source = "") {
  const sub = jwtSub(t.access)
  const uid = sub ? `infinall-${sub.replace(/-/g, "").slice(0, 12)}` : clientIdOf(refreshToken)
  return {
    type: "oauth",
    access: credentialOf(refreshToken),
    refresh: "",
    expires: t.expiresAt,
    accountId: `Infinall ${uid.replace(/^infinall-/, "").slice(0, 6)}`,
    uid,
    metadata: { kind: "direct", source, at: Date.now(), accountKey: sub || "" },
  }
}

/** 把一个非 2xx 的 fetch Response 变成我们自己的错误 Response。 */
function jsonResponse(obj, status = 200) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  })
}

/**
 * 直连模式的 fetch：只接管 /chat/completions，其余（/models）本地回。
 */
function directFetch({ ctx, auth }) {
  return async (input, init = {}) => {
    const url = typeof input === "string" ? input : (input?.url ?? String(input ?? ""))
    const signal = init?.signal

    if (/\/models\b/.test(url) && !/\/chat\//.test(url)) {
      return jsonResponse({
        object: "list",
        data: Object.keys(staticModels()).map((id) => ({ id, object: "model", created: 0, owned_by: "infinall" })),
      })
    }
    if (!/\/chat\/completions\b/.test(url)) return fetch(input, withUa(init))

    let body = {}
    try {
      body = typeof init?.body === "string" ? JSON.parse(init.body) : (init?.body ?? {})
    } catch {
      return errorResponse("请求体不是合法 JSON", 400, CODES.invalidRequest)
    }

    const model = String(body?.model ?? "").split("/").pop() || "claude-opus-5-5"
    if (!MODELS.some(([id]) => id === model)) {
      return errorResponse(`没有这个模型：${model}（可用：${MODELS.map(([id]) => id).join(" / ")}）`, 404, CODES.modelNotFound)
    }

    const split = splitMessages(body?.messages)
    if (split.error) return errorResponse(split.error, 400, CODES.invalidRequest)

    const refreshToken = refreshTokenOf(accessOf(auth))
    if (!refreshToken) {
      return errorResponse("这份凭据里没有 refresh_token：卡片上点「浏览器登录 Infinall」重登一次", 401, CODES.sessionExpired, {
        signIn: "expired",
      })
    }

    const wantStream = body?.stream === true

    // 一次 401 自动重试（换 token 之后）
    const runOnce = async (force) => {
      const access = await ensureAccess(refreshToken, { ctx, auth, force })
      const { runId } = await startRun({ access, model, message: split.message, history: split.history, signal })
      return { access, runId }
    }

    let started
    try {
      try {
        started = await runOnce(false)
      } catch (e) {
        if (Number(e?.status) === 401) started = await runOnce(true)
        else throw e
      }
    } catch (e) {
      const detail = String(e?.message ?? e).slice(0, 200)
      if (e?.status) return failureOfStatus(e.status, detail, e.retryAfter)
      return errorResponse(`连不上 Infinall：${detail}`, 503, CODES.upstreamUnavailable)
    }

    const { access, runId } = started

    // ---------- 非流式 ----------
    if (!wantStream) {
      const texts = []
      let routed = model
      let promptTokens = 0
      let credits = 0
      try {
        for await (const ev of readEvents({ access, runId, signal })) {
          if (ev.kind === "text") texts.push(ev.value)
          else if (ev.kind === "model" && ev.value) routed = ev.value
          else if (ev.kind === "context") promptTokens = Number(ev.value?.used) || promptTokens
          else if (ev.kind === "credits") credits = ev.value
          else if (ev.kind === "error") {
            return errorResponse(`上游报错：${JSON.stringify(ev.value).slice(0, 200)}`, 502, CODES.upstreamError)
          }
        }
      } catch (e) {
        if (e?.status) return failureOfStatus(e.status, String(e.message ?? "").slice(0, 200), e.retryAfter)
        return errorResponse(`读回复失败：${String(e?.message ?? e).slice(0, 200)}`, 502, CODES.upstreamError)
      }
      return jsonResponse(openAiReply({ model, routed, text: texts.join(""), promptTokens, credits }))
    }

    // ---------- 流式 ----------
    const cid = `chatcmpl-${crypto.randomUUID().replace(/-/g, "").slice(0, 24)}`
    const created = Math.floor(Date.now() / 1000)
    let routed = model
    const encoder = new TextEncoder()

    const chunk = (delta, finish = null, extra = {}) =>
      encoder.encode(
        `data: ${JSON.stringify({
          id: cid,
          object: "chat.completion.chunk",
          created,
          model: routed,
          ...extra,
          choices: [{ index: 0, delta, finish_reason: finish }],
        })}\n\n`,
      )

    const stream = new ReadableStream({
      async start(controller) {
        let promptTokens = 0
        let credits = 0
        let sawError = null
        try {
          for await (const ev of readEvents({ access, runId, signal })) {
            if (ev.kind === "text") controller.enqueue(chunk({ content: ev.value }))
            else if (ev.kind === "model" && ev.value) routed = ev.value
            else if (ev.kind === "context") promptTokens = Number(ev.value?.used) || promptTokens
            else if (ev.kind === "credits") credits = ev.value
            else if (ev.kind === "error") {
              sawError = ev.value
              break
            }
          }
        } catch (e) {
          sawError = { message: String(e?.message ?? e).slice(0, 200), status: e?.status ?? 0 }
        }

        if (sawError) {
          // 流式错误帧也要带 status：宿主靠它决定「换号重试」还是「这个模型坏了」
          const status = Number(sawError?.status) > 0 ? Number(sawError.status) : 502
          controller.enqueue(
            encoder.encode(
              `data: ${JSON.stringify({
                error: { message: JSON.stringify(sawError).slice(0, 300), type: "upstream_error", status },
              })}\n\n`,
            ),
          )
        } else {
          const usage = {
            prompt_tokens: promptTokens,
            completion_tokens: 0,
            total_tokens: promptTokens,
            ...(credits ? { credits } : {}),
          }
          controller.enqueue(chunk({}, "stop", { usage }))
        }
        controller.enqueue(encoder.encode("data: [DONE]\n\n"))
        controller.close()
      },
    })

    return new Response(stream, {
      status: 200,
      headers: { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache" },
    })
  }
}

/**
 * @param {*} ctx 宿主上下文（`ctx.magpie.option` / `ctx.client.auth` 可能不存在）
 */
export const InfinallAuthPlugin = async (ctx = {}, _options) => {
  // 开关在使用点实时读（切换只重拉模型，不重跑工厂）
  const option = (key) => {
    try {
      return ctx?.magpie?.option?.(PROVIDER, key)
    } catch {
      return undefined
    }
  }

  return {
    config: async (config) => {
      config.provider ??= {}
      const provider = (config.provider[PROVIDER] ??= {
        name: PROVIDER_NAME,
        npm: SDK,
        api: BASE,
        models: staticModels(),
      })
      if (!provider.models || Object.keys(provider.models).length === 0) {
        provider.models = staticModels()
      }
    },

    provider: {
      id: PROVIDER,
      async models() {
        return staticModels()
      },
    },

    auth: {
      provider: PROVIDER,
      icon: ICON,
      maxConcurrency: 4,

      options: [
        {
          key: "show-bridge-status",
          label: "卡片显示桥状态",
          description:
            "用桥模式（粘 bridge_key）时，刷新卡片顺便问一次桥的 /healthz（3 秒超时），把「桥在线 / 离桥」写到额度那一行。浏览器登录模式不看桥。",
          default: true,
          placement: "top",
        },
        {
          // 放在「插件选项」区（不设 placement）—— 就你说的「高级里面」那种感觉，不占顶部
          key: "safe-mode",
          label: "风控保护（限速 10 次/分 + 随机抖动 + 浏览器头）",
          description:
            "打开后每个上游请求之间排队、每分钟最多 10 次（上游应用层上限是 30，CloudFront 那层只看像不像脚本），并补齐 origin / referer / sec-ch-ua 这些浏览器会带的头。关掉会快，但更容易被 WAF 拦（429 为空 body、连只读接口也拦）。默认开。",
          default: true,
        },
        {
          key: "heartbeat",
          label: "保活心跳（每 10 分钟刷一次 token）",
          description:
            "accessToken 15 分钟就过期，光靠聊天触发刷新，隔一阵不用就会掉登录。打开后每 10 分钟主动 refresh 一次，并把轮换后的 token 写回，会话长期有效；遇到凭据被吊销会自动停。默认开，除非你自己要关。",
          default: true,
        },
      ],

      methods: [
        {
          type: "oauth",
          label: "浏览器登录 Infinall",
          // 打开一个**全新的临时 profile** 的受控 Chromium，你登录完就自动把 refresh_token 读走
          async authorize(inputs, { signal } = {}) {
            // magpie 的 oauth 契约：authorize() 必须返回 { callback }。
            // 宿主判 `typeof a.callback !== "function"` 就报
            // "…'s sign-in gave nothing to finish it with"。
            // 早先这里直接 return 凭据对象，所以浏览器登录永远「登录未完成」。
            return {
              url: LOGIN_URL,
              method: "auto", // 不需要用户回填 code，callback 自己把登录做完
              instructions: "浏览器已打开 Infinall 登录页。登录完成后回到 magpie 点「继续」。",
              callback: async (_code, { signal: cbSignal } = {}) => {
                const sig = cbSignal ?? signal
                try {
                  // ① 已有缓存：先试，命中就秒过
                  const cached = readCachedToken()
                  if (cached) {
                    try {
                      const t = await exchangeOnce(cached)
                      const rt = t.rotatedRefresh || cached
                      writeCachedToken(rt, { access: t.access, expiresAt: t.expiresAt, source: "cache" })
                      // 注意顺序：oauthResult() 自己带 type:"oauth"，必须让它先展开，
                      // 再把 type:"success" 盖上去 —— 反过来会被 oauth 覆盖，宿主判非 success 直接丢。
                      return { ...oauthResult(t, rt, "cache"), type: "success" }
                    } catch (e) {
                      // 只有凭据真死了才清；429 / 网络错误保留，否则一次限流就把好 token 扔掉
                      if (!isCredentialDead(e)) throw e
                      clearCachedToken()
                    }
                  }

                  const browser = findBrowser() ?? browserCandidates()[0]
                  if (!browser?.path) {
                    throw new Error("没找到 Chromium 系浏览器（Chrome / Edge / Brave / Vivaldi 都行）")
                  }

                  // ② 固定 profile：这次没登完，下次打开还是登录态
                  const got = await grabRefreshToken({
                    browser,
                    url: LOGIN_URL,
                    cookieName: COOKIE_NAME,
                    timeoutMs: 240_000,
                    signal: sig,
                  })
                  // ③ 取到 cookie 那一刻已落盘，这里再验一次并轮换
                  const t = await exchangeOnce(got.refreshToken)
                  const rt = t.rotatedRefresh || got.refreshToken
                  writeCachedToken(rt, { access: t.access, expiresAt: t.expiresAt, browser: got.browser })
                  return { ...oauthResult(t, rt, got.browser || "browser"), type: "success" }
                } catch (e) {
                  return { type: "failed", error: String(e?.message ?? e) }
                }
              },
            }
          },
        },
        {
          type: "api",
          label: "infinall-bridge key",
          placeholder: "bridge-…（桥 config.json 里的 bridge_key；桥在别的机器上写 key@http://host:port/v1）",
        },
      ],

      /**
       * 凭据 → provider 配置。**纯本地**（只有桥模式会打一次 /healthz，且在 usage 里）。
       */
      async loader(getAuth) {
        const auth = await getAuth()
        const raw = accessOf(auth)

        // ① 浏览器登录凭据 → 直连 Infinall（自己接管 fetch）
        if (refreshTokenOf(raw)) {
          applyGuardrails({ ctx, auth, refreshToken: refreshTokenOf(raw) })
          return {
            baseURL: `${APP_API}/chat/api`, // 只是给 ai-sdk 拼 URL 用，实际请求被 fetch 接管
            apiKey: "direct",
            fetch: directFetch({ ctx, auth }),
          }
        }

        // ② bridge_key → 走本地桥
        const parsed = parseBridgeKey(raw)
        if (parsed.error) {
          return {
            baseURL: BASE,
            apiKey: "missing",
            fetch: async () => errorResponse(parsed.error, 400, CODES.invalidRequest),
          }
        }
        return {
          baseURL: parsed.baseURL,
          apiKey: parsed.key,
          fetch: async (input, init) => {
            try {
              return await fetch(input, withUa(init))
            } catch (e) {
              const code = e?.cause?.code || e?.code || e?.message || "ECONNREFUSED"
              return errorResponse(
                `连不上 infinall-bridge（${parsed.baseURL}）：${code}。先把桥起起来：uvicorn app:app --host 127.0.0.1 --port 18612`,
                503,
                CODES.upstreamUnavailable,
              )
            }
          },
        }
      },

      /** 额度那一行：直连模式说明登录态，桥模式看桥的健康。 */
      async usage(getAuth) {
        const auth = await getAuth()
        const raw = accessOf(auth)
        const meta = auth?.metadata ?? {}

        if (refreshTokenOf(raw)) {
          // 额度：balance（余额）+ transactions（授信总额）→ used/limit，magpie 才会画进度条
          let summary = null
          let note = ""
          try {
            const rt = refreshTokenOf(raw)
            const cached = readCachedAccess(rt)
            const access =
              cached && cached.expiresAt - Date.now() > 60_000 ? cached.access : await ensureAccess(rt, { ctx, auth })
            summary = await fetchCreditSummary(access)
          } catch (e) {
            note = e?.status === 429 ? "（被限流，稍后自动重试）" : "（读不到，稍后再看）"
          }

          return {
            plan: "Infinall",
            windows: [
              summary
                ? {
                    name: "credits",
                    // used + limit 才是进度条的输入；只给 balance 会被当成 text-only 塞进 aside
                    used: summary.used,
                    limit: summary.granted,
                    unit: "credits",
                    display: `剩 ${summary.balance.toLocaleString("zh-CN")} / ${summary.granted.toLocaleString("zh-CN")} credits`,
                  }
                : {
                    name: "credits",
                    used: 0,
                    limit: 1000,
                    unit: "credits",
                    display: `直连 app.infinall.ai · 每条消息按档位扣 credits${note}`,
                  },
            ],
            uid: meta?.accountKey ? `infinall-${String(meta.accountKey).replace(/-/g, "").slice(0, 12)}` : clientIdOf(raw),
          }
        }

        const parsed = parseBridgeKey(raw)
        if (parsed.error) return { error: parsed.error, windows: [] }

        const base = parsed.baseURL.replace(/\/v1\/?$/, "")
        let display = `${MODELS.length} 个模型 · 经桥 ${base}`
        if (option("show-bridge-status") !== false) {
          const st = await bridgeStatus({ baseURL: parsed.baseURL })
          display = st.up
            ? `桥在线 ${base} · ${MODELS.length} 个模型`
            : `桥离线（${base}）：先启动 infinall-bridge${st.status ? `，HTTP ${st.status}` : ""}`
        }
        return {
          plan: "infinall-bridge",
          windows: [{ name: "bridge", display }],
          uid: clientIdOf(parsed.key),
        }
      },

      /** 续期：oauth 型沿用 refresh 钩子 —— 这里用 refresh_token 换新的 accessToken。 */
      async refresh(auth) {
        const rt = refreshTokenOf(accessOf(auth))
        if (!rt) return auth
        // 走单飞 + 落盘：宿主持有的那份与磁盘缓存必须同步，
        // 否则下一次宿主拿旧 token 去打 → REFRESH_TOKEN_REVOKED（2026-12-10 线上就是这么坏的）
        const t = await exchangeOnce(rt)
        const next = t.rotatedRefresh || rt
        writeCachedToken(next, { access: t.access, expiresAt: t.expiresAt, source: "refresh-hook" })
        return {
          ...auth,
          access: credentialOf(next),
          expires: t.expiresAt,
        }
      },
    },
  }
}

/** 测试与排错用的内部出口。 */
export const _internal = {
  PROVIDER,
  PROVIDER_NAME,
  BASE,
  APP_API,
  SDK,
  MODELS,
  LOGIN_URL,
  COOKIE_NAME,
  staticModels,
  parseBridgeKey,
  accessOf,
  clientIdOf,
  bridgeStatus,
  failureOf,
  refreshTokenOf,
  credentialOf,
  splitMessages,
  ensureAccess,
  isCredentialDead,
  heartbeatBeat,
  tokenCache,
  ICON,
}
