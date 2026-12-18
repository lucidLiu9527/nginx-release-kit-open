import React, { useState } from "react";
import { createRoot } from "react-dom/client";
import "./style.css";
function App() {
  const [detail, setDetail] = useState("");
  return (
    <main>
      <p>NGINX RELEASE KIT</p>
      <h1>React 应用已就绪</h1>
      <p>同一份构建产物，从局域网预览到正式发布。</p>
      <button
        onClick={async () => {
          const module = await import("./lazy");
          setDetail(module.message);
        }}
      >
        加载独立页面模块
      </button>
      <output>{detail}</output>
      <a href={`${import.meta.env.BASE_URL}orders/42`}>验证深层路由刷新</a>
    </main>
  );
}
createRoot(document.getElementById("root")!).render(<App />);
