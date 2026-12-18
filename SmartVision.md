# SmartVision 本机视觉工作台

Windows 10/11，建议 Python 3.10–3.12。使用包含 `run_web.py` 的 `feature/smartvision` 分支。保留 Ultralytics AGPL-3.0 许可证，模型权重及个人实验数据不随 Git 发布。

## 来源与许可

SmartVision 是基于 [Ultralytics](https://github.com/ultralytics/ultralytics) 的独立修改版，非官方产品。2026-12-18 增加了网页标注、在线 VLM 接入和本机 YOLOE 跟踪。原版权声明保留，修改版继续采用 [AGPL-3.0](./LICENSE)。

分发或向网络用户提供修改版时，请保留许可和修改说明，并向用户免费提供与实际运行版本对应的完整源代码（包括构建和安装脚本）。部署其他版本时，请同步更新网页中的源码链接。

## 首次安装

在项目根目录打开 PowerShell。新环境需要安装本仓库的依赖；已有本地虚拟环境时无需重复创建。

```powershell
python -m venv .venv
.\.venv\Scripts\python.exe -m pip install -e . -r smartvision\requirements.txt
.\.venv\Scripts\python.exe -m pip install git+https://github.com/ultralytics/CLIP.git
.\start.bat
```

将可信的 `yoloe-26s-seg.pt` 和文字提示所需 `mobileclip2_b.ts` 放到项目根目录；缺失时模型库首次推理可能访问网络下载。启动后访问 <http://127.0.0.1:8000>，在服务窗口按 Ctrl+C 退出。仅面向单用户本机使用，不要做公网转发。

如果顶部显示「仅预览」，请双击 `start.bat`，通过上面的本机地址打开，而不是直接打开 HTML 或用静态服务器预览。「本机在线」表示本机设置接口已响应，不代表云端密钥或模型已验证。

## 验证流程

1. 停止摄像头后导入 `ultralytics` 下 `assets` 中的 `bus.jpg`，或授权摄像头并选择设备和分辨率，点击「定格标注」。摄像头开启时导入图片会用它作为跟踪参考，建议保持画面尺寸与目标位置一致。
2. 在左侧行人上拖框，调整四角和名称。仅勾选需要的框。视觉模式不调用在线模型；文字模式还需填写英文类别（例如 `person`）。图片只检测一帧，摄像头会持续跟踪。快照保存到浏览器下载目录。
3. 在线识别需在设置中填写支持图片的 OpenAI Chat Completions HTTPS 根地址（通常以 `/v1` 结尾）、模型、密钥和供应商对应的坐标格式。保存后测试连接会发送短文本，可能计费。点击识别才会上传定格画面；确认或修正候选框后启动本地跟踪。空描述用于识别主要物体。
4. 自动模式先用视觉框，全部目标丢失超过 2 秒且都有英文名时切换文本，跟踪编号可能变化。云端找回默认关闭；启用后，摄像头全部丢失 5 秒会上传一帧并暂停，需再次确认。相同外观、远距离移动或遮挡可能导致错配，不保证身份恢复。
5. 设置页保存时一并记录当前摄像头与分辨率。配置覆盖保存到 `%LOCALAPPDATA%\SmartVision\settings.db`，密钥由 Windows 当前用户 DPAPI 加密。密钥留空保留原值，输入新值替换，勾选删除清除；切换服务地址需重新提供或清除密钥。设置下次开始跟踪时生效。框选只保留在当前会话。

个人耳机盒实验 Notebook 从仓库根目录运行，训练数据、原有 `best.pt` 和测试图需自行提供，与网页免训练运行无关。
