# Nhật ký tuần 04 · Team G6 · 30/11–06/12/2026

> Bản chép từ nhật ký của Team G6 trong repo A-049 (`nhat-ky-tuan/tuan4/tuan_04.md`), bỏ mã số thành viên. Bản gốc là bản cập nhật chính.

**Nền tảng:** Kaggle T4, GitHub Actions, Modal và Vercel.

**Dữ liệu / dự án:** BDD100K · [Weather Diffusion N3-08A](https://github.com/namhai923/weather-diffusion-N3-08A).

**Phạm vi:** So sánh bốn hướng A/B/C/D và chọn bản D làm nền cho MVP. Hướng phát triển tiếp theo là tích hợp workflow ComfyUI từ bản thử nghiệm D+ vào pipeline D, ưu tiên chất lượng mưa, tuyết và giữ nhãn BDD100K.

## Thành viên và phân công

| Thành viên | Vị trí | Đóng góp ghi nhận trong tuần |
|---|---|---|
| Nguyễn Minh Nam Hải | Benchmark và triển khai | Cập nhật pipeline D, tổng hợp benchmark, cấu hình GitHub Actions để deploy backend lên Modal. |
| Trần Xuân Bắc | Pipeline chuyển thời tiết | Bổ sung notebook quickstart và mã chuyển thời tiết trong PR #4. |
| Kiều Quang Trường | Notebook, ComfyUI và demo | Thêm notebook BDD100K, phát triển ComfyUI D+, đưa lại tùy chọn mưa theo Notebook B, làm giao diện xem và sinh ảnh từ Kaggle. |

## Công việc

### So sánh A/B/C/D trên Kaggle T4

| Hướng | Cách làm | Kết quả và quyết định |
|---|---|---|
| A | Img2img với ControlNet Canny và Depth, thêm hiệu ứng vật lý sau khuếch tán. | Làm mốc thời gian và giữ nhãn. Bỏ qua tuyết vì A chưa có chế độ này. |
| B | Dùng CLIP nhận diện bối cảnh và tạo ảnh điều kiện trước khuếch tán. | Dùng lại cách tạo mưa của B, gồm mặt đường ướt và phản xạ, làm tùy chọn trong notebook. |
| C | Thêm ControlNet Tile, chỉnh ánh sáng và phục hồi chi tiết. | KID × 1.000 khoảng 0,89 trong benchmark tham chiếu. Giữ C làm mốc so sánh độ giống ảnh thật. |
| D | Kết hợp C với khóa vùng bounding box trong lúc khử nhiễu, hiệu ứng mưa/sương và bước chỉnh ánh sáng từ trước khuếch tán. | Chọn D v2 để deploy. Benchmark ghi nhận 66,5% hộp được phát hiện lại trước lớp hiệu ứng cuối, 97,7% ảnh đạt kiểm tra thời tiết CLIP và 82,7 ảnh hữu ích/giờ theo ngưỡng giữ hộp 0,7. |

Các số trên lấy từ benchmark Kaggle T4. Phép đo giữ hộp dựa trên detector, khớp cùng lớp với IoU ≥ 0,5. Chỉ số ảnh hữu ích/giờ tính các ảnh đạt cả ngưỡng giữ hộp và kiểm tra thời tiết. [Slide benchmark A/B/C/D](https://claude.ai/artifact/A7CpjvShZWgDygcTQw5Lhp) · [Số liệu và mô tả bản D](https://github.com/namhai923/weather-diffusion-N3-08A/blob/074231c/README.md#development-and-benchmark)

### Bản D hiện chạy trên Modal

| Bước | Model hoặc thành phần | Ứng dụng trong dự án |
|---|---|---|
| 1. Nhận cấu hình | API và prompt | Nhận ảnh, bounding box và tham số thời tiết. Đặt từ khóa thời tiết và thời điểm trước, kiểm soát độ dài prompt ở 77 token. |
| 2. Ước lượng độ sâu | Depth Anything V2 Base, dự phòng Small | Tạo bản đồ gần–xa cho ControlNet Depth và điều chỉnh độ dày sương theo khoảng cách. |
| 3. Phân vùng ảnh | SegFormer-B0 (ADE20K) | Tách trời, mặt đường và vật thể để tạo trời âm u, làm ướt mặt đường, thêm lớp tuyết bám và chỉnh sáng theo vùng. |
| 4. Chuyển ảnh | Realistic Vision V5.1 (SD 1.5), VAE ft-mse, ControlNet Canny, Depth và Tile | Realistic Vision sinh ảnh theo thời tiết đích. VAE mã hóa và giải mã ảnh. Canny giữ đường biên, Depth giữ bố cục gần–xa, Tile hỗ trợ giữ màu và chi tiết. Pipeline khóa vùng bounding box trong một phần quá trình khử nhiễu. |
| 5. Xuất kết quả | Lớp hiệu ứng và metadata | Thêm hiệu ứng cuối theo tham số, trả ảnh cùng thông tin cấu hình để tái lập lượt chạy. |

[Mã backend của bản D](https://github.com/namhai923/weather-diffusion-N3-08A/blob/074231c/backend/weather_gen.py)

### Workflow ComfyUI D+ thử nghiệm trên Kaggle

- D+ dùng một workflow ComfyUI với checkpoint SD 1.5, ba ControlNet và Differential Diffusion. Mask từ bounding box giảm mức khử nhiễu quanh vật thể có nhãn. Workflow lưu dưới dạng JSON để xem lại các node và cấu hình từng lượt.
- Notebook cho chọn ảnh hoặc số ảnh, điều kiện đích, mức độ và thời điểm ngày, đêm hoặc chạng vạng. Với mưa, có thể chọn chạy lại Notebook B bằng Realistic Vision V5.1, UniPC và nhận diện bối cảnh bằng CLIP ViT-B/32. Với tuyết, ưu tiên lớp tuyết bám trên lề, vỉa hè và mép đường để giảm các đốm trắng phủ toàn ảnh.
- HTML xem kết quả Kaggle theo ảnh, thời tiết, thời điểm và mức độ, có ảnh trước/sau và lớp hiển thị box, polygon. Notebook có thêm giao diện Gradio để chọn cấu hình và gửi lệnh sinh ảnh mới trong lúc phiên Kaggle chạy. [Hướng dẫn và demo D+](https://github.com/namhai923/weather-diffusion-N3-08A/tree/feat/comfyui-bdd100k-mvp/comfyui)

## Báo cáo tuần 4 · Buổi 2

**Tiến độ ngày 06/12/2026**

### ✅ Đã xong

- Hoàn thành slide đối chiếu A/B/C/D và chốt hướng lấy D làm nền để tích hợp ComfyUI. PR #5 đã vào `main` và GitHub Actions báo deploy bản D dùng Diffusers lên Modal thành công. Workflow ComfyUI đang ở nhánh thử nghiệm Kaggle. [PR #5](https://github.com/namhai923/weather-diffusion-N3-08A/pull/5) · [Log deploy Modal](https://github.com/namhai923/weather-diffusion-N3-08A/actions/runs/47647061600/job/146074424331)
- Đã sinh ảnh mưa và tuyết thử nghiệm trên Kaggle và xuất HTML kiểm tra. Một ảnh mưa mức vừa chạy theo Notebook B mất **30,47 giây** và giữ **51 mục nhãn trong JSON** ở kích thước 1.280 × 720. Mẫu này còn cần đối chiếu nhãn với vật thể trên ảnh kết quả. [Notebook Kaggle](https://www.kaggle.com/code/quangtruongkiu/bdd100k-comfyui-kaggle)

### 🔄 Đang làm

Chuẩn bị nối workflow ComfyUI vào bước sinh ảnh của D, dùng mask từ bounding box để bảo vệ vật thể có nhãn. Dùng Notebook B làm mốc đối chiếu cho mưa, tập trung vào mặt đường ướt, phản xạ và độ rõ của xe, biển báo, vạch đường. Với tuyết, tiếp tục chỉnh lớp tuyết bám trên lề và vỉa hè.

### 🚧 Vướng mắc

Ảnh mưa D+ còn có ca thiếu độ ướt và phản xạ so với Notebook B. Khi giảm hạt tuyết, một số cảnh mất dấu hiệu tuyết nếu lớp tuyết bám quá nhẹ. JSON vẫn chứa nhãn nhưng ảnh có thể làm biến dạng hoặc mờ vật thể, nhất là biển báo, đèn giao thông và đối tượng nhỏ ở xa. Bản tích hợp cần được kiểm thử về tỷ lệ giữ nhãn, thời gian mỗi ảnh và luồng Vercel → Modal.

### 🔗 Link

- [Repo nhóm N3-08A](https://github.com/namhai923/weather-diffusion-N3-08A)
- [Slide benchmark A/B/C/D](https://claude.ai/artifact/A7CpjvShZWgDygcTQw5Lhp)
- [Giao diện WeatherGen trên Vercel](https://weathergen.vercel.app/)
- [Notebook và Output ComfyUI trên Kaggle](https://www.kaggle.com/code/quangtruongkiu/bdd100k-comfyui-kaggle/output)
- [Nhánh ComfyUI D+ và hướng dẫn demo](https://github.com/namhai923/weather-diffusion-N3-08A/tree/feat/comfyui-bdd100k-mvp)

### ❓ Câu hỏi cho mentor

Khi tích hợp ComfyUI vào D, nhóm nên đặt ngưỡng giữ nhãn tối thiểu nào so với bản D hiện tại, nhất là với đèn giao thông và biển báo nhỏ? Với các ảnh đạt ngưỡng, mentor đề xuất đánh giá độ tự nhiên của mưa và tuyết theo tiêu chí nào?

## Kế hoạch tuần tới

- Tích hợp workflow ComfyUI vào D và so sánh với bản D hiện tại trên cùng tập ảnh, seed và thời tiết. Dùng kết quả mưa của Notebook B để đối chiếu riêng. Ghi thời gian mỗi ảnh, tỷ lệ hộp ghép đúng và kết quả duyệt trực quan.
- Chạy thử workflow trên Kaggle, sau đó kiểm thử luồng Vercel → Modal với bản tích hợp. Duyệt overlay trước khi xuất ảnh kèm nhãn.
