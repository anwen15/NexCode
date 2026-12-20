using System;
using System.Collections.Generic;
using System.Linq;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Input;
using System.Windows.Media;

namespace NexCode
{
    sealed partial class Client
    {
        // A null task identifies the coordinator. Pane order is local to this view.
        readonly List<string> paneIds = new List<string>();
        readonly Dictionary<string, ScrollViewer> paneBodies = new Dictionary<string, ScrollViewer>();
        int dragIndex = -1;
        bool expert, motionPaused;
        bool EmptyExpert { get { return expert && paneIds.Count == 0; } }
        StackPanel Panes { get { return Find<StackPanel>("Panes"); } }

        void SetupExpert()
        {
            Button("Expert").Click += delegate {
                if (Active == null || Active.tasks == null || moving || pending || disconnected) return;
                Save();
                if (expert) {
                    ResetExpert();
                    intervening = false;
                    Render(true);
                } else {
                    expert = true;
                    FocusConversation(null);
                }
            };
            Button("Reopen").Click += delegate { SelectConversation(null); };
            Button("Motion").Click += delegate {
                motionPaused = !motionPaused;
                UpdateMotion();
                DrawPanel();
            };
            UpdateMotion();
            Find<ScrollViewer>("ExpertScroll").SizeChanged += delegate { SizePanes(); };
        }

        void UpdateMotion()
        {
            var button = Button("Motion");
            button.Content = motionPaused ? "\uE768" : "\uE769";
            button.ToolTip = motionPaused ? "恢复集群动画" : "暂停集群动画，任务继续执行";
            button.IsEnabled = SystemParameters.ClientAreaAnimation;
            System.Windows.Automation.AutomationProperties.SetName(button, button.ToolTip.ToString());
        }

        void ResetExpert()
        {
            expert = false;
            dragIndex = -1;
            paneIds.Clear();
        }

        void ClosePane(string id)
        {
            if (pending || moving || !paneIds.Contains(id)) return;
            StopReview();
            Save();
            int index = paneIds.IndexOf(id);
            paneIds.RemoveAt(index);
            if (id != workerId) { RenderPanes(true); return; }
            if (EmptyExpert) {
                workerId = workerDispatch = null;
                intervening = false;
                Render(true);
                return;
            }
            var next = paneIds[Math.Min(index, paneIds.Count - 1)];
            FocusConversation(next == null ? null : Active.tasks.Single(t => t.id == next));
        }

        void SizePanes()
        {
            if (paneIds.Count == 0) return;
            double width = Find<ScrollViewer>("ExpertScroll").ActualWidth;
            foreach (Border pane in Panes.Children)
                pane.Width = Math.Max(320, Math.Floor(width / paneIds.Count) - 10);
        }

        internal void MovePane(int from, int to)
        {
            if (from < 0 || to < 0 || from >= paneIds.Count || to >= paneIds.Count || from == to) return;
            var pane = (Border)Panes.Children[from];
            var id = paneIds[from];
            paneIds.RemoveAt(from);
            paneIds.Insert(to, id);
            Panes.Children.RemoveAt(from);
            Panes.Children.Insert(to, pane);
            pane.BringIntoView();
        }

        void EnableMove(Button title, Border pane)
        {
            title.Cursor = Cursors.SizeAll;
            title.ToolTip = "点击选中，拖动标题或按 Alt + ← / → 调整顺序";
            title.PreviewKeyDown += delegate(object sender, KeyEventArgs e) {
                if (e.Key != Key.System || (e.SystemKey != Key.Left && e.SystemKey != Key.Right)) return;
                int index = Panes.Children.IndexOf(pane);
                MovePane(index, index + (e.SystemKey == Key.Left ? -1 : 1));
                title.Focus();
                e.Handled = true;
            };
            Point start = new Point();
            title.PreviewMouseLeftButtonDown += delegate(object sender, MouseButtonEventArgs e) {
                start = e.GetPosition(Window);
            };
            title.PreviewMouseMove += delegate(object sender, MouseEventArgs e) {
                if (!title.IsMouseCaptured || e.LeftButton != MouseButtonState.Pressed ||
                    Math.Abs(e.GetPosition(Window).X - start.X) < SystemParameters.MinimumHorizontalDragDistance) return;
                title.ReleaseMouseCapture();
                dragIndex = Panes.Children.IndexOf(pane);
                try { DragDrop.DoDragDrop(title, new DataObject("NexCode.Pane", true), DragDropEffects.Move); }
                finally { dragIndex = -1; }
            };
            pane.AllowDrop = true;
            pane.PreviewDragOver += delegate(object sender, DragEventArgs e) {
                if (dragIndex < 0) return;
                e.Handled = true;
                e.Effects = DragDropEffects.Move;
                var strip = Find<ScrollViewer>("ExpertScroll");
                double x = e.GetPosition(strip).X;
                if (x < 32) strip.LineLeft();
                else if (x > strip.ActualWidth - 32) strip.LineRight();
                title.Background = Color(Tint);
            };
            pane.DragLeave += delegate { title.Background = Brushes.Transparent; };
            pane.PreviewDrop += delegate(object sender, DragEventArgs e) {
                title.Background = Brushes.Transparent;
                if (dragIndex < 0) return;
                e.Handled = true;
                MovePane(dragIndex, Panes.Children.IndexOf(pane));
            };
        }

        DockPanel Identity(Work task)
        {
            var row = new DockPanel();
            var avatar = Robot(task == null, false);
            avatar.Margin = new Thickness(0, 0, 9, 0);
            row.Children.Add(avatar);
            if (task != null && task.status == "running") {
                var activity = Activity();
                DockPanel.SetDock(activity, Dock.Right);
                row.Children.Add(activity);
            }
            var caption = Text(task == null ? "总 Agent" : WorkerName(task) + "   ·   " + Name(task), 14, Ink, true);
            caption.TextWrapping = TextWrapping.NoWrap;
            caption.TextTrimming = TextTrimming.CharacterEllipsis;
            row.Children.Add(caption);
            return row;
        }

        Border CreatePane(Work task, ScrollViewer body)
        {
            string id = task == null ? null : task.id;
            string name = task == null ? "总 Agent" : WorkerName(task);
            var layout = new DockPanel();
            var pane = Card(layout, "White", id == workerId ? "#49B395" : Line, 0, 15);
            pane.Margin = new Thickness(5, 0, 5, 0);
            var head = new DockPanel { Margin = new Thickness(6, 5, 8, 5) };
            var close = ActionButton("×", () => ClosePane(id));
            close.Tag = "close-pane-" + (id ?? "root");
            close.Foreground = Color(Muted);
            close.FontSize = 18;
            close.Padding = new Thickness(8, 1, 8, 1);
            close.ToolTip = "关闭" + name + "窗口，保留任务和草稿";
            System.Windows.Automation.AutomationProperties.SetName(close, "关闭" + name + "窗口");
            head.Children.Add(close);
            var title = ActionButton(Identity(task), () => SelectConversation(task));
            title.Tag = "pane-" + (id ?? "root");
            title.HorizontalContentAlignment = HorizontalAlignment.Stretch;
            title.Padding = new Thickness(4, 0, 4, 0);
            head.Children.Add(title);
            DockPanel.SetDock(head, Dock.Top);
            layout.Children.Add(head);
            var rule = new Border { Height = 1, Background = Color(Line), Margin = new Thickness(14, 0, 14, 0) };
            DockPanel.SetDock(rule, Dock.Top);
            layout.Children.Add(rule);
            layout.Children.Add(body);
            EnableMove(title, pane);
            return pane;
        }

        void RenderPanes(bool focus)
        {
            var host = Find<Grid>("ConversationHost");
            var strip = Find<ScrollViewer>("ExpertScroll");
            strip.Visibility = Show(expert && !EmptyExpert);
            Button("Reopen").Visibility = Show(EmptyExpert);
            Find<Grid>("InputArea").Visibility = Label("Footer").Visibility = Show(!EmptyExpert);
            thread.Margin = expert ? new Thickness(14, 12, 14, 8) : new Thickness(34, 28, 34, 22);
            if (!expert && scroll.Parent == host) return;

            // Keep independent reading positions across runtime snapshots and view changes.
            foreach (var previous in paneBodies) {
                var body = previous.Value;
                offsets[previous.Key] = body.ScrollableHeight > 0 && body.ScrollableHeight - body.VerticalOffset < 8
                    ? Double.PositiveInfinity : body.VerticalOffset;
            }
            paneBodies.Clear();
            if (scroll.Parent != null) ((Panel)scroll.Parent).Children.Remove(scroll);
            Panes.Children.Clear();
            if (!expert) { host.Children.Insert(0, scroll); return; }
            foreach (string id in paneIds) {
                Work task = id == null ? null : Active.tasks.Single(t => t.id == id);
                var body = scroll;
                if (task != null) {
                    var messages = new StackPanel { Margin = new Thickness(15, 12, 15, 8) };
                    WorkerConversation(task, messages);
                    body = new ScrollViewer { Content = messages };
                }
                string key = task == null ? route : route + "/" + task.id + "/" + task.dispatchId;
                paneBodies.Add(key, body);
                Panes.Children.Add(CreatePane(task, body));
                body.ScrollToVerticalOffset(offsets.ContainsKey(key) ? offsets[key] : 0);
            }
            SizePanes();
            if (focus && !EmptyExpert) {
                strip.UpdateLayout();
                ((Border)Panes.Children[paneIds.IndexOf(workerId)]).BringIntoView();
            }
        }
    }
}
