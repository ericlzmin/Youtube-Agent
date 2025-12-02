#!/usr/bin/env python
# -*- coding: utf-8 -*-
# Author: MuyuCheney
# Date: 2024-10-15

import sys
from pathlib import Path

# Add the project root directory to the Python path
project_root = Path(__file__).parent.parent
sys.path.insert(0, str(project_root))

from langchain_openai import ChatOpenAI
from bili_server.document_loader import DocumentLoader
from bili_server.edges import EdgeGraph
from bili_server.generate_chain import create_generate_chain
from bili_server.graph import GraphState
from bili_server.grader import GraderUtils
from bili_server.nodes import GraphNodes

from langgraph.graph import END, StateGraph


def create_parser_components(api_key: str, model: str, base_url: str = None):
    """
    创建并初始化解析器组件和评分器实例。

    Args:
    api_key (str): 用于访问OpenAI服务的API密钥。
    model (str): 使用的模型名称。
    base_url (str): API 的基础 URL（可选）。

    Returns:
    dict: 包含所有创建的组件实例的字典。
    """

    # Create retriever instance for document retrieval
    retriever = DocumentLoader()

    # Create an LLM model instance configured to use the specified model and temperature
    llm_params = {
        "api_key": api_key,
        "model": model,
        "temperature": 0
    }
    if base_url:
        llm_params["base_url"] = base_url
    
    llm = ChatOpenAI(**llm_params)

    # Create a generation chain for language model-based generation tasks
    generate_chain = create_generate_chain(llm)

    # Initialize grader instance for creating and managing multiple grading tools
    grader = GraderUtils(llm)

    # Create a grader to assess the relevance of retrieved documents to the user's query
    retrieval_grader = grader.create_retrieval_grader()

    # Create a grader to evaluate whether the model's responses contain hallucinations
    hallucination_grader = grader.create_hallucination_grader()

    # Create a code evaluator to assess the correctness of code execution results
    code_evaluator = grader.create_code_evaluator()

    # Create a question rewriter to optimize user queries so they are easier for the model to understand and answer
    question_rewriter = grader.create_question_rewriter()

    # Return a dictionary containing all components for use in other parts of the code
    return {
        "llm": llm,
        "retriever": retriever,
        "generate_chain": generate_chain,
        "retrieval_grader": retrieval_grader,
        "hallucination_grader": hallucination_grader,
        "code_evaluator": code_evaluator,
        "question_rewriter": question_rewriter
    }


def create_workflow(api_key: str, model: str, base_url: str = None):
    """
    创建并初始化工作流以及其组成的节点和边。

    Returns:
    StateGraph: 完全初始化和编译好的工作流对象。
    """

    # Call the function and directly destructure the dictionary to get all instances
    (llm, retriever, generate_chain,
     retrieval_grader, hallucination_grader,
     code_evaluator, question_rewriter) = create_parser_components(api_key, model, base_url).values()

    # Initialize graph structure
    workflow = StateGraph(GraphState)

    # Create an instance of graph nodes
    graph_nodes = GraphNodes(llm, retriever, retrieval_grader, hallucination_grader, code_evaluator, question_rewriter)

    # Create an instance of edge nodes
    edge_graph = EdgeGraph(hallucination_grader, code_evaluator)

    # Define nodes
    workflow.add_node("retrieve", graph_nodes.retrieve)  # retrieve documents
    workflow.add_node("grade_documents", graph_nodes.grade_documents)  # grade documents
    workflow.add_node("generate", graph_nodes.generate)  # generate answers
    workflow.add_node("transform_query", graph_nodes.transform_query)  # transform query

    # Create the graph
    workflow.set_entry_point("retrieve")
    workflow.add_edge("retrieve", "grade_documents")
    workflow.add_conditional_edges(
        "grade_documents",
        edge_graph.decide_to_generate,
        {
            "transform_query": "transform_query",
            "generate": "generate",
        }
    )
    workflow.add_edge("transform_query", "retrieve")
    workflow.add_conditional_edges(
        "generate",
        edge_graph.grade_generation_v_documents_and_question,
        {
            "not supported": "generate",
            "useful": END,
            "not useful": "transform_query",
        }
    )

    # Compile the graph
    chain = workflow.compile()
    return chain


if __name__ == '__main__':
    import os
    from dotenv import load_dotenv, find_dotenv

    load_dotenv(find_dotenv())

    create_workflow(os.getenv('OPENAI_API_KEY'),
                    os.getenv('model'),
                    )
