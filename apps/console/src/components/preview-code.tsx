"use client";
import { useMemo, useState } from "react";
import qrcode from "qrcode-generator";
export default function PreviewCode({ urls }: { urls: string[] }) {
  const [selected, setSelected] = useState(urls[1] ?? urls[0]),
    [visible, setVisible] = useState(false);
  const image = useMemo(() => {
    if (!visible) return "";
    const code = qrcode(0, "M");
    code.addData(selected);
    code.make();
    return code.createDataURL(4, 4);
  }, [selected, visible]);
  return (
    <div className="preview-code">
      <button className="text-button" onClick={() => setVisible((v) => !v)}>
        {visible ? "收起二维码" : "显示访问二维码"}
      </button>
      {visible ? (
        <div className="qr-area">
          <label className="field">
            <span>访问地址 / 网卡</span>
            <select
              value={selected}
              onChange={(e) => setSelected(e.target.value)}
            >
              {urls.map((url) => (
                <option key={url} value={url}>
                  {url}
                </option>
              ))}
            </select>
          </label>
          <img
            width={132}
            height={132}
            src={image}
            alt={`访问 ${selected} 的二维码`}
          />
          <p className="small muted">
            手机需连接相同局域网；127.0.0.1 仅用于本机。
          </p>
        </div>
      ) : null}
    </div>
  );
}
