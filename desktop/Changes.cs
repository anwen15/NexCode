using System;
using System.Linq;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Media;

namespace NexCode
{
    public class Repository
    {
        public string id, path;
    }

    public class ChangeSet
    {
        public bool demo, ready;
        public string version, problem;
        public ChangeTarget[] targets;
        public ChangeItem[] items;
        public ChangeReview[] reviews;
    }

    public class ChangeTarget
    {
        public string repo, root, branch, state, commit, patch;
        public string @base;
    }

    public class ChangeItem
    {
        public string task, repo, file, path, patch, state, dispatch;
    }

    public class ChangeReview
    {
        public string task;
        public bool? pass;
    }

    sealed partial class Client
    {
        bool development;
        string writeFiles;

        void AddRepository()
        {
            if (disconnected || pending || !live || state.archived) return;
            var previous=state;
            using (var dialog=new System.Windows.Forms.FolderBrowserDialog()) {
                dialog.Description="选择已提交的受信任 Git 仓库根目录";
                dialog.ShowNewFolderButton=false;
                if (dialog.ShowDialog()!=System.Windows.Forms.DialogResult.OK) return;
                string path=dialog.SelectedPath;
                if (previous.repositories.Any(r=>String.Equals(r.path,path,StringComparison.OrdinalIgnoreCase))) {
                    Error("此仓库已登记。");
                    return;
                }
                int number=2;
                while (previous.repositories.Any(r=>r.id=="repo"+number)) number++;
                string repo="repo"+number;
                if (MessageBox.Show(Window,"将 "+path+" 登记为 "+repo+"，供本项目后续协作使用。\n这会更新项目策略，旧任务可能无法继续或合入。请先完成在途任务。",
                    "登记协作仓库",MessageBoxButton.OKCancel,MessageBoxImage.Question,MessageBoxResult.Cancel)!=MessageBoxResult.OK) return;
                Write(new {action="repository.add",previous.instance,previous.projectId,expectedPolicyVersion=previous.policyVersion,
                    repo,path,requestId=Guid.NewGuid().ToString()});
            }
        }

        void DevelopmentOptions(StackPanel thread, CheckBox approve, CheckBox fallback)
        {
            var toggle=new CheckBox {Content=live ? "隔离开发  ·  仅允许写入指定文件" : "演示隔离开发  ·  使用独立样例仓库",
                Tag="development",IsChecked=development,Foreground=Color(Ink),Margin=new Thickness(0,0,0,10)};
            var box=new StackPanel();
            if (live) {
                foreach (var r in state.repositories)
                    box.Children.Add(Text(r.id+"    "+r.path,13,Ink));
                var add=ActionButton("登记协作仓库…",AddRepository,Tint);
                add.HorizontalAlignment=HorizontalAlignment.Left;
                add.Margin=new Thickness(0,6,0,6);
                box.Children.Add(add);
            }
            box.Children.Add(Text("每行一个文件任务，最多 6 项，例如 main:src/index.js。以干净分支的最新提交为基线。仅支持 64 KB 内的文本写入。",13,Muted));
            var entry=new TextBox {Text=writeFiles ?? (live ? "" : "main:src/example.txt\r\nmain:test/example.txt"),
                AcceptsReturn=true,MaxLength=1200,Height=78,Padding=new Thickness(8),Tag="file-list",
                FontFamily=new FontFamily("Consolas"),VerticalScrollBarVisibility=ScrollBarVisibility.Auto,Margin=new Thickness(0,8,0,8)};
            entry.TextChanged+=delegate {writeFiles=entry.Text;};
            box.Children.Add(entry);
            box.Children.Add(Text("固定账号依次执行，账号池可并行。两项独立复核会收到组合差异和报告，合入前还需你确认。",13,Muted));
            var card=Card(box,"#F5F8F7","#DFEBE8",14,16);
            card.Margin=new Thickness(0,0,0,14);
            Action update=()=>{
                development=toggle.IsChecked==true;
                card.Visibility=development ? Visibility.Visible : Visibility.Collapsed;
                approve.Visibility=development ? Visibility.Collapsed : Visibility.Visible;
                if (!live) fallback.Visibility=approve.Visibility;
                if (development) writeFiles=entry.Text;
            };
            toggle.Click+=delegate {update();};
            update();
            thread.Children.Add(toggle);
            thread.Children.Add(card);
        }

        static string ShortVersion(string value) { return value==null ? "待生成" : value.Substring(0,Math.Min(value.Length,12)); }

        static string ChangeState(string state)
        {
            switch(state) {
                case "review": return "待核对";
                case "merging": return "合入结果待核实";
                case "merged": return "已合入";
                case "cleaning": return "清理待核实";
                case "cleaned": return "已清理";
                case "ready": return "已保存";
                case "writing": return "开发中";
                case "frozen": return "交接中";
                case "retained": return "已保留";
                case "unknown": return "结果未知";
                case "allocating": return "分配中";
                default: return "等待交付";
            }
        }

        void DrawChanges(Session run, StackPanel thread)
        {
            var changes=run.changes;
            if (changes==null) return;
            var box=new StackPanel();
            box.Children.Add(Text((changes.demo ? "样例仓库" : "隔离开发")+"    ·    独立复核通过 "+changes.reviews.Count(r=>r.pass==true)+" / 2",15,Ink,true));
            if (changes.problem!=null) box.Children.Add(Text(changes.problem,13,"#9A4528"));
            else if (changes.reviews.Any(r=>r.pass==false))
                box.Children.Add(Text("复核未通过，已阻止合入。请查看报告并重新发起开发。",13,"#9A4528"));
            foreach (var target in changes.targets) {
                var row=new WrapPanel { Margin=new Thickness(0,8,0,0) };
                var open=ActionButton("差异与审批   ·   "+target.repo,()=>ReviewChanges(run,target),Tint);
                open.Tag="changes-"+target.repo;
                open.Margin=new Thickness(0,0,10,0);
                row.Children.Add(open);
                row.Children.Add(Text(target.branch.Replace("refs/heads/","")+"    "+ShortVersion(target.@base)+"    "+ChangeState(target.state),13,Muted));
                box.Children.Add(row);
            }
            var card=Card(box,"White","#DFEBE8",14,16);
            card.Margin=new Thickness(0,8,0,16);
            thread.Children.Add(card);
        }

        void ReviewChanges(Session run, ChangeTarget target)
        {
            var changes=run.changes;
            var owner=state.instance;
            bool cleanup=target.state=="merged" || target.state=="cleaning";
            var items=changes.items.Where(i=>i.repo==target.repo).ToArray();
            string paths=String.Join("\n",items.Select(i=>i.task+"  ·  "+i.file+"  ·  "+ChangeState(i.state)+"\n"+i.path));
            var dialog=new Window {Owner=Window,Title="差异与审批  ·  "+target.repo,Width=Math.Min(850,SystemParameters.WorkArea.Width*0.9),
                Height=Math.Min(740,SystemParameters.WorkArea.Height*0.9),WindowStartupLocation=WindowStartupLocation.CenterOwner,
                ShowInTaskbar=false,Background=Color("White")};
            dialog.Resources.MergedDictionaries.Add(Window.Resources);
            var layout=new DockPanel {Background=Color("White")};
            var body=new DockPanel {Margin=new Thickness(20)};
            layout.Children.Add(body);
            var title=Text(target.repo+"   /   "+target.branch.Replace("refs/heads/","")+"     "+ShortVersion(target.@base)+"  →  "+ShortVersion(target.commit),17,Ink,true);
            DockPanel.SetDock(title,Dock.Top);
            body.Children.Add(title);
            var status=Text((changes.demo ? "离线样例    ·    " : "")+ChangeState(target.state)+"    ·    复核通过 "+
                changes.reviews.Count(r=>r.pass==true)+" / 2    ·    "+(changes.version==null ? "等待完整候选" : "git diff --check 通过"),13,Muted);
            DockPanel.SetDock(status,Dock.Top);
            body.Children.Add(status);
            var bar=new WrapPanel {Margin=new Thickness(0,10,0,0)};
            var close=ActionButton("关闭",()=>dialog.Close());
            close.IsCancel=true;
            bar.Children.Add(close);
            var apply=ActionButton(cleanup ? "确认清理工作区…" : "确认合入当前仓库…",()=>{
                string warning=cleanup ? "仅删除下列已合入的独立工作区，保留差异与报告。\n"+paths :
                    "将当前仓库快进至已复核提交。其他仓库需单独确认。\n"+target.root+"\n"+target.branch+"\n"+target.commit;
                if (!ConfirmChange(dialog,cleanup,warning)) return;
                if (disconnected || moving || pending || Active==null || Active.runId!=run.runId || state.instance!=owner ||
                    Active.changes==null || !Active.changes.ready || Active.changes.version!=changes.version ||
                    !Active.changes.targets.Any(t=>t.repo==target.repo && t.state==target.state)) {
                    dialog.Close();
                    Error("目标或授权已变更，请重新打开差异与审批。");
                    return;
                }
                pending=true;
                UpdateSend();
                Write(new {action=cleanup ? "changes.cleanup" : "changes.merge",run.runId,instance=owner,changes.version,
                    target.repo,requestId=Guid.NewGuid().ToString()});
                dialog.Close();
            },Tint);
            apply.Tag="apply-change";
            apply.IsEnabled=changes.ready && !state.archived && !disconnected && target.state!="cleaned";
            if (target.state!="cleaned") bar.Children.Add(apply);
            DockPanel.SetDock(bar,Dock.Bottom);
            body.Children.Add(bar);
            string evidence=String.Join("\n\n",run.tasks.Where(t=>t.id.StartsWith("review-") || items.Any(i=>i.task==t.id))
                .Select(t=>t.id+"   "+(t.output ?? t.error ?? "等待报告")));
            string versions=target.root+"\n组合版本  "+(changes.version ?? "尚未生成")+
                "\n"+String.Join("\n",changes.targets.Select(t=>t.repo+"   "+ChangeState(t.state)+"   "+t.commit));
            var content=new TextBox {IsReadOnly=true,FontFamily=new FontFamily("Consolas, Microsoft YaHei UI"),FontSize=14,
                Foreground=Color(Ink),Background=Color("#F5F8F7"),BorderBrush=Color("#DFEBE8"),Padding=new Thickness(12),
                Margin=new Thickness(0,12,0,0),HorizontalScrollBarVisibility=ScrollBarVisibility.Auto,VerticalScrollBarVisibility=ScrollBarVisibility.Auto,
                TextWrapping=TextWrapping.Wrap,
                Text=(changes.problem==null ? "" : changes.problem+"\n\n")+
                    (target.patch ?? String.Join("\n",items.Select(i=>i.task+"  ·  "+i.file+"\n"+i.patch)))+
                    "\n执行与复核证据\n"+evidence+"\n\n仓库与候选版本\n"+versions+"\n\n独立工作区\n"+paths};
            body.Children.Add(content);
            dialog.Content=layout;
            dialog.ShowDialog();
        }

        bool ConfirmChange(Window parent, bool cleanup, string warning)
        {
            var dialog=new Window {Owner=parent,Title=cleanup ? "确认清理" : "确认合入",ShowInTaskbar=false,
                WindowStartupLocation=WindowStartupLocation.CenterOwner,Width=Math.Min(580,parent.ActualWidth),
                MaxHeight=parent.ActualHeight,SizeToContent=SizeToContent.Height,Background=Color("White")};
            dialog.Resources.MergedDictionaries.Add(Window.Resources);
            var layout=new DockPanel {Margin=new Thickness(20)};
            var bar=new WrapPanel {Margin=new Thickness(0,14,0,0)};
            var cancel=ActionButton("取消",()=>dialog.DialogResult=false);
            cancel.IsCancel=true;
            var confirm=ActionButton(cleanup ? "清理已合入的工作区" : "合入此版本",()=>dialog.DialogResult=true,Tint);
            confirm.Tag="confirm-change";
            bar.Children.Add(cancel);
            bar.Children.Add(confirm);
            DockPanel.SetDock(bar,Dock.Bottom);
            layout.Children.Add(bar);
            layout.Children.Add(new ScrollViewer {Content=Text(warning,14,Ink),VerticalScrollBarVisibility=ScrollBarVisibility.Auto});
            dialog.Content=layout;
            return dialog.ShowDialog()==true;
        }
    }
}
