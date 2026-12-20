using System;
using System.Linq;
using System.Windows;
using System.Windows.Controls;

namespace NexCode
{
    sealed partial class Client
    {
        static string Windows(CostEstimate value)
        {
            return "主窗口 "+(value.primary.HasValue ? value.primary+" 点" : "未设")+
                "  ·  次窗口 "+(value.secondary.HasValue ? value.secondary+" 点" : "未设")+
                (value.buffer.HasValue ? "  ·  余量 "+value.buffer+" 点" : "");
        }

        void Respond(Session run, InboxItem item, string choice, string answer=null)
        {
            if (disconnected || moving || pending || Active==null || Active.runId!=run.runId) return;
            pending=true;
            UpdateSend();
            Write(new { action="inbox.respond", run.runId, instance=state.instance, expectedState=run.status,
                run.planVersion, expectedControlSequence=run.controlSequence, itemId=item.id, item.revision,
                requestId=Guid.NewGuid().ToString(), choice, text=answer });
        }

        void AnswerQuestion(Session run, InboxItem item)
        {
            var dialog=new Window {Owner=Window,Title="答复 Worker",Width=520,SizeToContent=SizeToContent.Height,
                WindowStartupLocation=WindowStartupLocation.CenterOwner,ShowInTaskbar=false};
            var form=new StackPanel {Margin=new Thickness(22)};
            form.Children.Add(Text(Name(run.tasks.Single(t=>t.id==item.taskId)),16,Ink,true));
            form.Children.Add(new ScrollViewer {Content=Text(item.body,14,Ink),MaxHeight=160,Margin=new Thickness(0,10,0,10)});
            var entry=new TextBox {MaxLength=2000,Height=120,AcceptsReturn=true,TextWrapping=TextWrapping.Wrap,
                VerticalScrollBarVisibility=ScrollBarVisibility.Auto,Padding=new Thickness(8)};
            form.Children.Add(entry);
            form.Children.Add(Text("答复后会重新派发此任务，可能消耗额度。",13,Muted));
            var send=ActionButton("答复并继续",()=>dialog.DialogResult=true,Tint);
            send.HorizontalAlignment=HorizontalAlignment.Right;
            send.IsEnabled=false;
            entry.TextChanged+=delegate {send.IsEnabled=entry.Text.Trim().Length>0;};
            form.Children.Add(send);
            dialog.Content=form;
            dialog.Loaded+=delegate {entry.Focus();};
            if (dialog.ShowDialog()==true) Respond(run,item,"answer",entry.Text.Trim());
        }

        void DrawInbox(Session run, StackPanel body, string taskId)
        {
            if (run.inbox==null) return;
            foreach (var item in run.inbox.Where(m=>taskId==null || m.taskId==taskId)) {
                bool question=item.kind=="question";
                var content=new StackPanel();
                var task=run.tasks.Single(t=>t.id==item.taskId);
                var title=question ? WorkerName(task)+"  ·  "+Name(task) : "总 Agent  ·  追加任务";
                var status=item.state=="answered" ? "已答复" : item.state=="approved" ? "已批准" :
                    item.state=="rejected" ? "已拒绝" : item.state=="cancelled" ? "已取消" :
                    item.state=="coordinator" ? "等待"+(item.peer ?? "总 Agent") : question ? "等待你答复" : "等待你确认";
                content.Children.Add(Text(title+"    "+status,14,Accent,true));
                var message=Text(item.body,14,Ink);
                message.Margin=new Thickness(0,6,0,6);
                content.Children.Add(message);
                if (item.progress!=null) content.Children.Add(Text(item.progress,13,Muted));
                if (item.reason!=null) content.Children.Add(Text(item.reason,13,Muted));
                if (item.answer!=null) content.Children.Add(Text((item.by=="user"?"你":item.by=="coordinator"?"总 Agent":item.by)+"    "+item.answer,14,Ink));
                if (!question) foreach (string id in item.targets) {
                    var target=run.tasks.Single(t=>t.id==id);
                    content.Children.Add(Text(Name(target)+"  ·  "+target.account,14,Ink,true));
                    content.Children.Add(Text("验收  "+target.acceptance+"    交付  "+target.deliverable,13,Muted));
                    if (target.estimate!=null) content.Children.Add(Text("预计  "+Windows(target.estimate),13,Muted));
                    content.Children.Add(Text(target.budget==null ? "未设置单次窗口上界" : "预算  "+Windows(target.budget),13,Muted));
                    if (target.dependsOn.Length>0) content.Children.Add(Text("读取报告  "+String.Join("、",target.dependsOn),13,Muted));
                }
                if (run.status=="running" && !disconnected && !state.archived) {
                    var actions=new WrapPanel {Margin=new Thickness(0,8,0,0)};
                    if (item.state=="coordinator") {
                        actions.Children.Add(ActionButton("我来答复",()=>Respond(run,item,"takeover"),Tint));
                    } else if (item.state=="user" && question) {
                        actions.Children.Add(ActionButton("填写答复",()=>AnswerQuestion(run,item),Tint));
                        if (item.canReturn) actions.Children.Add(ActionButton("交还总 Agent",()=>Respond(run,item,"return")));
                    } else if (item.state=="user") {
                        content.Children.Add(Text("沿用原账号授权和每次预算，批准后可能消耗额度。",13,Muted));
                        var accept=ActionButton("批准只读任务",()=>Respond(run,item,"approve"),Tint);
                        accept.Tag="approve-batch";
                        actions.Children.Add(accept);
                        actions.Children.Add(ActionButton("拒绝本批",()=>Respond(run,item,"reject")));
                    }
                    if (actions.Children.Count>0) content.Children.Add(actions);
                }
                var card=Card(content,"White",Line,14,16);
                card.Margin=new Thickness(0,0,0,12);
                body.Children.Add(card);
            }
        }
    }
}
