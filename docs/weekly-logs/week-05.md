# Nhật ký tuần 05 · Team G6 · 07–13/12/2026

> Bản chép từ nhật ký của Team G6 trong repo A-049 (`nhat-ky-tuan/tuan5/tuan_05.md`), bỏ mã số thành viên. Bản gốc là bản cập nhật chính.

**Cập nhật ngày 13/12/2026.**

**Dữ liệu / dự án:** BDD100K · WeatherGen N3-08A.

**Phạm vi:** Đưa bản E lên web, hoàn thiện giao diện, làm trang giới thiệu cùng video marketing, và pilot QC mưa đêm. Phần thu thập dữ liệu QC cho mưa, tuyết, nhiều mây và sương mù chuyển sang [Hướng phát triển](#hướng-phát-triển). Trong pilot, Kiều Quang Trường phụ trách chuẩn bị dữ liệu, chạy notebook Kaggle, duyệt nhãn và tổng hợp kết quả YOLO.

## Đóng góp từ thứ Năm 10/12 đến thứ Bảy 12/12

| Thành viên | Phần việc | Pull request |
|---|---|---|
| Nguyễn Minh Nam Hải | Giao diện ứng dụng, giao diện cho bản E, trang giới thiệu, trang báo cáo kỹ thuật, bản dịch Anh/Việt | [#12](https://github.com/namhai923/weather-diffusion-N3-08A/pull/12), [#13](https://github.com/namhai923/weather-diffusion-N3-08A/pull/13), [#14](https://github.com/namhai923/weather-diffusion-N3-08A/pull/14), [#16](https://github.com/namhai923/weather-diffusion-N3-08A/pull/16), [#17](https://github.com/namhai923/weather-diffusion-N3-08A/pull/17), [#20](https://github.com/namhai923/weather-diffusion-N3-08A/pull/20), [#21](https://github.com/namhai923/weather-diffusion-N3-08A/pull/21), [#22](https://github.com/namhai923/weather-diffusion-N3-08A/pull/22) |
| Trần Xuân Bắc | Bản E của pipeline và notebook benchmark D/E | [#15](https://github.com/namhai923/weather-diffusion-N3-08A/pull/15) |
| Đàm Trần Minh Quang | Báo cáo trình bày WeatherGen và video mascot | [#18](https://github.com/namhai923/weather-diffusion-N3-08A/pull/18) |
| Bạch Sỹ Núi | Chuẩn bị ảnh cho slide và làm ảnh thumbnail cho trang web | – |
| Kiều Quang Trường | Pilot QC mưa đêm, luồng Kaggle và CVAT, hướng dẫn QC cho nhóm | [Hướng dẫn QC](qc-guide-cvat.md) |

## Cập nhật từ thứ Năm 10/12

### Bản E đã deploy

Bản E giữ nguyên các bước của D và thêm một bước cuối, **phục hồi chi tiết**. Bước này đưa đường nét của ảnh gốc, biển báo và đèn giao thông trở lại dưới ánh sáng mới, mạnh nhất ở vùng có bounding box. Bản E vào `main` ngày 11/12 và thay D làm bản duy nhất chạy trên web. GitHub Actions deploy backend lên Modal thành công, lần gần nhất lúc 00:43 ngày 12/12. [Log deploy](https://github.com/namhai923/weather-diffusion-N3-08A/actions/runs/48839412796)

Nhóm so D với E trên 50 ảnh BDD100K, 12 điều kiện thời tiết và ánh sáng, seed 42, chấm bằng YOLO11m:

| Chỉ số | D | E |
|---|---:|---:|
| Vật thể giữ đúng vị trí | 78,7% | **90,4%** |
| Vật thể nhỏ giữ được (dưới 32 × 32 px) | 50,5% | **79,4%** |
| Ảnh Pass / Review / Reject | 9 / 25 / 16 | **15 / 30 / 5** |
| Đúng thời tiết theo CLIP | 57,4% | 59,6% |
| Vẻ ảnh chụp theo CLIP | **0,476** | 0,445 |

So từng ảnh, E giữ vật thể tốt hơn D ở 22 ảnh, ngang D ở 25 ảnh và không kém D ở ảnh nào. Ba ảnh còn lại không có vật thể để chấm. [Kết quả đầy đủ](https://weathergen.vercel.app/report)

Những điểm cần lưu ý khi đọc số liệu:

- E giữ nhãn tốt hơn nhưng ảnh kém tự nhiên hơn D một chút.
- Đêm → Ngày vẫn yếu nhất, giữ 70% vật thể và 27% vật thể nhỏ. Với ca này, notebook benchmark có thêm vòng sửa cục bộ xe bị mất. Bản trên web không chạy vòng sửa đó.
- Mỗi điều kiện chỉ có 3–11 ảnh. Thời gian mỗi ảnh và VRAM của E chưa được đo.

### Giao diện ứng dụng

- **Theo dõi từng bước:** lưới thẻ hiện ảnh và tiến độ của từng bước sinh ảnh. Bước phục hồi chi tiết của E có thẻ riêng, phóng to vùng thay đổi nhiều nhất.
- **Chạy lô và duyệt ảnh:** làm lại màn hình Batch với tiến độ theo thời gian thực và cửa sổ xem từng ảnh. Cập nhật phần sinh lại ảnh trong Review queue.
- **Dùng trên nhiều cỡ màn hình:** bố cục riêng cho điện thoại, máy tính bảng và máy tính. Trên điện thoại, menu nằm ở cạnh dưới và có thể phóng ảnh bằng hai ngón tay.
- **Hai ngôn ngữ:** trang giới thiệu, báo cáo và ứng dụng đều có tiếng Anh và tiếng Việt.

### Trang giới thiệu và video marketing

- **[Trang giới thiệu](https://weathergen.vercel.app/)** có tranh phố đường tàu Hà Nội với thanh kéo so sánh trời quang và thời tiết mới. Người xem có thể thả ảnh của mình vào để mở ứng dụng. Ứng dụng chuyển sang địa chỉ [`/app`](https://weathergen.vercel.app/app).
- **[Video marketing 45 giây](https://weathergen.vercel.app/landing/weathergen-intro.mp4)** dạng dọc 1080 × 1920, đặt ở cuối trang giới thiệu. Mascot đám mây đi qua TP. Hồ Chí Minh, Hà Nội và Đà Nẵng trong nắng, mưa, đêm, sương mù và tuyết, còn các box nhãn vẫn bám đúng vật thể. Thông điệp: *One image. Every weather. Same labels.* Nhóm đang hoàn thiện nốt video; bản hiện có đã xem được trên web.
- **[Báo cáo kỹ thuật](https://weathergen.vercel.app/report)** trình bày bài toán, phương pháp A–E, kiến trúc và kết quả, có biểu đồ và ảnh trước/sau cho 12 điều kiện.

Kiểm tra ngày 12/12: trang giới thiệu, báo cáo và ba màn hình Generate, Batch, Review queue đều mở được, video tải được. Lượt kiểm tra không sinh ảnh trên Modal.

## Pilot QC và đối chứng YOLO đầu tuần

- **Giao diện WeatherGen đã triển khai trên Vercel.** Kiểm tra ngày 09/12/2026 xác nhận cả ba màn hình **Generate**, **Batch** và **Review queue** đều hiển thị và điều hướng được. Lượt kiểm tra không phát sinh lượt sinh ảnh trên Modal. [Mở ứng dụng WeatherGen](https://weathergen.vercel.app/app)

- Sinh **20 ảnh mưa đêm** từ ảnh BDD100K trời quang ban ngày trên Kaggle. QC tự động xếp **2 Xanh / 6 Vàng / 12 Đỏ**. Khi đối chiếu toàn bộ nhãn BDD bằng **Before / After / Flick**, người duyệt giữ nguyên **9 ảnh**, sửa nhãn **11 ảnh**, loại **0 ảnh**. Số box giảm từ **376 xuống 353**. Có ca YOLO báo mất xe nhưng xe vẫn nhìn thấy, và ca Xanh vẫn có box nhỏ cần bỏ.
- Đưa quy trình sinh ảnh trên Kaggle và duyệt qua WeatherGen local vào hướng dẫn chạy lại. Bước duyệt chạy trên máy cá nhân và không dùng credit Modal. Slide HTML và dashboard tổng hợp ví dụ QC cùng kết quả đối chứng. [Hướng dẫn chạy local và demo](https://github.com/namhai923/weather-diffusion-N3-08A/tree/codex/bdd100k-night-rain-pilot/docs/mvp)
- Sinh đủ **60 ảnh tuyết** từ **30 ảnh nguồn** gồm 12 cảnh thành phố, 10 cao tốc và 8 khu dân cư. Mỗi ảnh nguồn tạo một bản tuyết ngày và một bản tuyết đêm. Hai ZIP Kaggle đã được tải về và kiểm tra đủ **2 + 58 ảnh**. Đến ngày 10/12 đã duyệt thử **2/60 ảnh**, cả hai giữ nguyên nhãn.

### Đối chứng YOLO trên 30 ảnh mưa đêm thật

Ba lượt train dùng cùng YOLO11n, 30 epoch và seed 42. Hai lượt có dữ liệu sinh dùng cùng 20 ảnh JPEG để đo ảnh hưởng của việc sửa nhãn. Train, validation và test tách theo video BDD100K.

| Dữ liệu train | Số ảnh | mAP@50 | mAP@50–95 | Precision | Recall |
|---|---:|---:|---:|---:|---:|
| Ảnh ban ngày gốc | 200 | 33,38% | 16,94% | 64,14% | 26,88% |
| Gốc + ảnh sinh với nhãn kế thừa (raw) | 220 | 43,97% | 24,39% | 64,48% | 33,34% |
| Gốc + ảnh sinh với nhãn đã duyệt (QC) | 220 | 41,60% | 24,01% | 63,91% | 34,55% |

So với raw, tập QC tăng Recall **1,21 điểm phần trăm** và giảm mAP@50–95 **0,37 điểm**. Đây là kết quả pilot với một seed và 30 ảnh test. Đối chứng giúp tách tác động của việc thêm ảnh sinh khỏi tác động của việc sửa nhãn trên cùng bộ ảnh. [Báo cáo và số liệu gốc](https://github.com/namhai923/weather-diffusion-N3-08A/blob/codex/bdd100k-night-rain-pilot/docs/mvp/results.md)

## Hướng phát triển

### Thu thập dữ liệu QC

Mục tiêu là có bộ ảnh đã được người duyệt nhãn, dùng để đo chất lượng của WeatherGen và làm dữ liệu huấn luyện. Bộ QC hiện có **210 ảnh**:

| Thời tiết | Ngày | Chiều chạng vạng | Đêm | Tổng |
|---|---:|---:|---:|---:|
| Nhiều mây | 15 | 15 | 15 | 45 |
| Sương mù | 15 | 15 | 15 | 45 |
| Mưa | 15 | 15 | 30 | 60 |
| Tuyết | 15 | 15 | 30 | 60 |

Các gói ảnh đã sinh lấy từ 50 ảnh nguồn BDD100K. Khi mở rộng, cần ưu tiên thêm ảnh nguồn mới để dữ liệu đa dạng hơn.

### Phân công QC theo điều kiện thời tiết

| Thành viên | Phần phụ trách |
|---|---|
| Bạch Sỹ Núi | Nhiều mây (Cloudy) |
| Đàm Trần Minh Quang | Sương mù (Foggy) |
| Trần Xuân Bắc | Mưa |
| Kiều Quang Trường | Tuyết |

[Hướng dẫn sửa nhãn, export COCO và chạy đối chiếu trên Kaggle](qc-guide-cvat.md)

### Nơi chạy notebook và giao diện WeatherGen

| Bước | Môi trường | Đầu ra |
|---|---|---|
| Sinh ảnh mưa, tuyết, nhiều mây và sương mù | **Kaggle GPU** chạy trực tiếp pipeline Realistic Vision + ControlNet và Verify từ mã WeatherGen. Lượt notebook dùng quota Kaggle và không phát sinh credit Modal. | Ảnh chuyển thời tiết, kết quả Verify và gói COCO 1.0 với prelabel BDD100K. |
| Duyệt và sửa box | **CVAT Online**. Thành viên nhập ZIP prelabel, sửa nhãn rồi xuất lại **COCO 1.0** với **Save images** tắt. | ZIP nhãn đã sửa theo từng người và từng lô. |
| Đối chiếu trước và sau QC | **Kaggle CPU**. Notebook dùng cùng ảnh sinh để so sánh ZIP prelabel gốc với ZIP CVAT đã sửa. | HTML đối chiếu và CSV thống kê box giữ nguyên, chỉnh vị trí, đổi lớp, thêm và bỏ. |
| Sinh ảnh trực tiếp trên web | Giao diện **WeatherGen trên Vercel** gọi backend **Modal** theo cấu hình triển khai. | Ảnh sinh theo yêu cầu trên web. |

Khi cần giảm số task CVAT, có thể gộp ảnh sáng, chiều chạng vạng và đêm của cùng một loại thời tiết vào một subset COCO. Bước đóng gói chạy bằng CPU. Khi đối chiếu, dùng đúng gói prelabel đã giao cho thành viên. [Quy tắc nhập dataset của CVAT](https://docs.cvat.ai/docs/dataset_management/import-datasets/)

### Việc tiếp theo

1. **Gom nhãn đã sửa.** Xuất COCO 1.0 từ CVAT cho đủ 210 ảnh, đối chiếu trước và sau QC, rồi thống kê số box giữ, sửa, thêm và bỏ theo từng thời tiết.
2. **Chạy đối chứng YOLO cho từng thời tiết, bắt đầu từ tuyết.** Chạy ba lượt baseline, raw và QC với cùng cấu hình. Với tuyết, dùng 60 ảnh thật để chọn checkpoint, rồi chấm riêng trên 30 ảnh tuyết ngày và 30 ảnh tuyết đêm thật. Chạy nhiều seed để kết quả chắc hơn pilot.
3. **Chỉnh ngưỡng Pass / Review / Reject theo quyết định của người duyệt.** Pilot mưa đêm cho thấy YOLO xếp Đỏ 12/20 ảnh, trong khi người duyệt không loại ảnh nào.
4. **Dùng dữ liệu QC để cải thiện bước chuyển thời tiết.** Ghép ảnh gốc, ảnh thời tiết và nhãn đã duyệt thành bộ huấn luyện thử nghiệm, chia train và validation theo ảnh nguồn.
5. **Nối ứng dụng với CVAT.** Gửi ảnh đã lưu sang project CVAT, gắn tag cho vật thể YOLO báo mất hoặc mới xuất hiện, rồi lấy nhãn đã sửa về. Bản thử nghiệm nằm ở [repo phát triển riêng](https://github.com/kieuwangtruong/weather-diffusion-cvat).
6. **Hoàn thiện số liệu của bản E.** Đo thời gian mỗi ảnh và VRAM, benchmark trên nhiều ảnh hơn, và cải thiện Đêm → Ngày.
