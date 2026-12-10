// 人工录制验收用的真实 Win32 窗口（不是产品代码）。
//
// 为什么需要它：本机没有安装可录制的游戏；记事本在同一进程里开多个窗口，
// 按进程名绑定无法唯一确定目标；画图这类新式应用会忽略 post_message 输入，
// 探测拿不到 accepted 的输入方式。这个窗口是普通 Win32 窗口（自绘 + 标准
// WM_LBUTTONDOWN / WM_KEYDOWN / WM_CHAR），既接受 post_message 输入，也能
// 用像素断言证明「点了哪里、打了什么字」。
//
// 编译（不新增 npm 依赖）：
//   csc /nologo /out:record-target.exe record-target.cs
// 产物 exe 由 .gitignore 排除。
using System;
using System.Drawing;
using System.Text;
using System.Windows.Forms;

namespace LingyiRecordTarget
{
    internal sealed class TargetForm : Form
    {
        private readonly StringBuilder typed = new StringBuilder();
        private readonly System.Collections.Generic.List<Point> dots =
            new System.Collections.Generic.List<Point>();
        private readonly Font font = new Font("Segoe UI", 32f, FontStyle.Regular);

        public TargetForm()
        {
            Text = "Lingyi Record Target";
            ClientSize = new Size(640, 480);
            BackColor = Color.White;
            StartPosition = FormStartPosition.Manual;
            Location = new Point(120, 120);
            DoubleBuffered = true;
            KeyPreview = true;
        }

        protected override void OnMouseDown(MouseEventArgs e)
        {
            base.OnMouseDown(e);
            if (e.Button == MouseButtons.Left)
            {
                dots.Add(new Point(e.X, e.Y));
                Invalidate();
            }
        }

        protected override void OnKeyPress(KeyPressEventArgs e)
        {
            base.OnKeyPress(e);
            if (e.KeyChar == '\b')
            {
                if (typed.Length > 0) typed.Length -= 1;
            }
            else if (!char.IsControl(e.KeyChar))
            {
                typed.Append(e.KeyChar);
            }
            Invalidate();
        }

        protected override void OnPaint(PaintEventArgs e)
        {
            base.OnPaint(e);
            e.Graphics.Clear(Color.White);
            using (SolidBrush brush = new SolidBrush(Color.Black))
            {
                foreach (Point dot in dots)
                {
                    e.Graphics.FillRectangle(brush, dot.X - 6, dot.Y - 6, 12, 12);
                }
            }
            e.Graphics.DrawString(typed.ToString(), font, Brushes.DarkBlue, 24f, 24f);
        }
    }

    internal static class Program
    {
        [STAThread]
        private static void Main()
        {
            Application.EnableVisualStyles();
            Application.Run(new TargetForm());
        }
    }
}
