import { notFound } from "next/navigation";
import { AgentLeadForm } from "@/components/AgentLeadForm";
import { agentPages, getAgentPage } from "@/content/agentPages";

export function generateStaticParams() {
  return agentPages.map((a) => ({ slug: a.slug }));
}

export default async function AgentFormPage({ params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  const agent = getAgentPage(slug);
  if (!agent) notFound();
  return <AgentLeadForm slug={agent.slug} agentFirstName={agent.name.split(" ")[0]} />;
}
