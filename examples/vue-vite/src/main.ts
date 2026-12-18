import { createApp, h, ref } from "vue";
import "./style.css";
createApp({
  setup() {
    const detail = ref("");
    return () =>
      h("main", [
        h("p", "NGINX RELEASE KIT"),
        h("h1", "Vue 应用已就绪"),
        h("p", "发布与回退使用可校验的不可变版本。"),
        h(
          "button",
          {
            onClick: async () => {
              detail.value = (await import("./lazy")).message;
            },
          },
          "加载独立页面模块",
        ),
        h("output", detail.value),
        h(
          "a",
          { href: `${import.meta.env.BASE_URL}orders/42` },
          "验证深层路由刷新",
        ),
      ]);
  },
}).mount("#app");
