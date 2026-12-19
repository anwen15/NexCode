using System;
using System.Collections.Generic;
using System.Linq;
using System.Windows;
using System.Windows.Controls;

namespace NexCode
{
    sealed partial class Client
    {
        readonly Dictionary<string, Dictionary<string,string>> budgets = new Dictionary<string, Dictionary<string,string>>();

        void BudgetEditor(WrapPanel editor, string id, ManagedAccount account)
        {
            editor.Children.Clear();
            if (account == null) return;
            if (account.account == AutoAccount)
                editor.Children.Add(Text("候选账号：" + String.Join("、",state.managedAccounts.Where(a=>a.poolWeight>0).Select(a=>a.account)) +
                    "。样本不足时请填写各窗口上界。   ",12,Violet));
            var q = account.quota;
            var bucket = q == null ? null : q.buckets.FirstOrDefault(b => b.limitId == "codex");
            if (bucket == null || bucket.windows.Length == 0) {
                if (budgets.ContainsKey(id) && budgets[id].Values.Any(v => v.Length > 0))
                    editor.Children.Add(Text("暂无窗口数据，已保留预算。请刷新额度或重新选择账号。", 12, Muted));
                else editor.Children.Add(Text(account.account == AutoAccount ? "请先刷新池内账号额度。" :
                    "没有有效额度窗口。固定账号可按原策略执行。", 12, Muted));
                return;
            }
            if (q.unavailable || q.expired)
                editor.Children.Add(Text("窗口数据待刷新，已填写预算的任务会等待有效观测。", 12, Muted));
            Dictionary<string,string> draft;
            if (!budgets.TryGetValue(id,out draft)) budgets[id] = draft = new Dictionary<string,string>();
            Action<string,string> field = (key,caption) => {
                string prior;
                draft.TryGetValue(key,out prior);
                var box = new TextBox { Width = 48, Text = prior ?? "", MaxLength = 3,
                    Padding = new Thickness(5,3,5,3), Margin = new Thickness(6,0,12,0), BorderBrush = Color(Line) };
                System.Windows.Automation.AutomationProperties.SetName(box,caption);
                box.TextChanged += delegate { draft[key] = box.Text.Trim(); };
                var group = new StackPanel { Orientation = Orientation.Horizontal, Margin = new Thickness(0,8,0,0) };
                group.Children.Add(Text(caption,12,Muted));
                group.Children.Add(box);
                editor.Children.Add(group);
            };
            foreach (var w in bucket.windows)
                field(w.type,(w.windowDurationMins>0 ? Duration(w.windowDurationMins) : w.type=="primary" ? "主窗口" : "次窗口") + "上界" +
                    (w.balance == null ? "" : "（可分配 " + w.balance.available.ToString("0.#") + "%）"));
            field("buffer","每窗余量");
        }

        bool ReadBudget(string id, out Dictionary<string,int> result)
        {
            result = new Dictionary<string,int>();
            Dictionary<string,string> draft;
            if (!budgets.TryGetValue(id,out draft)) return true;
            foreach (var entry in draft) {
                if (entry.Value.Length == 0) continue;
                int n;
                if (!Int32.TryParse(entry.Value,out n) || n < (entry.Key == "buffer" ? 0 : 1) || n > 100) return false;
                result[entry.Key] = n;
            }
            int buffer;
            result.TryGetValue("buffer",out buffer);
            return buffer == 0 || (result.Count > 1 && result.Where(p=>p.Key!="buffer").Max(p=>p.Value) + buffer <= 100);
        }

        void ShowCosts(Work task)
        {
            foreach (var item in task.costs ?? new TaskCost[0]) {
                string source = item.source == "p90" ? "近期 P90" : item.source == "max" ? "小样本最大值" :
                    item.source == "bound" ? "手动上界" : "缺少样本";
                string forecast = item.predicted.HasValue ? item.predicted.Value.ToString("0.##") : "未知";
                string description = "预计 " + forecast + "  ·  " + source + "  ·  " + item.count + " 条样本";
                if (item.low.HasValue) description += "\n" + (item.count >= 20 ? "P50–P90 " : "样本范围 ") + item.low + "–" + item.high;
                if (item.floor > 0) description += "\n低估修正下限 " + item.floor;
                description += "\n安全余量 " + item.buffer + "  ·  预留 " + item.future + "  ·  待核对 " + item.pending;
                if (item.actual.HasValue) description += "\n已确认消耗 " + item.actual +
                    (item.learnable == 1 ? "  ·  已纳入估算" : "  ·  仅记账");
                else if (item.ended.HasValue && item.started.HasValue)
                    description += item.delta.HasValue ? "\n同期账号增量 " + item.delta + "（归属待确认）" : "\n暂无同周期观测";
                Field(Duration(item.minutes) + "额度（百分点）",description);
                if (state.archived || item.actual.HasValue || !item.delta.HasValue || item.delta < 0 ||
                    !item.ended.HasValue || item.ended.Value >= item.resets * 1000) continue;
                var run = Active.runId;
                var owner = state.instance;
                var confirm = ActionButton("核对此窗口消耗", () => {
                    string prompt = Name(task) + "  ·  " + task.account + "  ·  " + Duration(item.minutes) +
                        "\n\n同期账号增量为 " + item.delta + " 个百分点。仅在确认已完整入账、没有其他调用混入且全部归属本次派发时继续。\n\n" +
                        "确认后将解除这笔待核对占用，符合条件的样本用于后续估算。";
                    if (MessageBox.Show(Window,prompt,"核对额度",MessageBoxButton.OKCancel,
                        MessageBoxImage.Question,MessageBoxResult.Cancel) == MessageBoxResult.OK)
                        Write(new { action = "quota.confirm", runId = run, instance = owner,
                            task.dispatchId, item.slot, item.delta, requestId = Guid.NewGuid().ToString() });
                }, Tint);
                confirm.Margin = new Thickness(0,0,0,12);
                panel.Children.Add(confirm);
            }
        }
    }
}
